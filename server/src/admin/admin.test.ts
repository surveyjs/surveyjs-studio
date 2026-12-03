import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EraseAccount } from "../accounts/erasure.js";
import { buildApp } from "../app.js";
import type { RequestUser } from "../auth/authenticate.js";
import { CSRF_COOKIE, SESSION_COOKIE } from "../auth/cookies.js";
import { createSessionCheck } from "../auth/session-check.js";
import { loadConfig } from "../config.js";
import { createProviders } from "../providers/index.js";
import { createMemoryLocalAccounts } from "../providers/memory-accounts.js";
import { PROJECT_A_ID } from "../providers/suite/expected.js";
import type { LocalAccountStore } from "../providers/types.js";
import { createAdminService, type AdminServiceOptions } from "./service.js";

const ADMIN_EMAIL = "first-admin@example.com";
const ADMIN_PASSWORD = "first admin password";
const NEW_PASSWORD = "the new user's password";
const DAY = 24 * 60 * 60 * 1000;

interface Session {
  readonly cookie: string;
  readonly csrf: string;
}

/** The session and CSRF cookies a response sets. */
function sessionOf(response: LightMyRequestResponse): Session {
  const set = [response.headers["set-cookie"]].flat().filter((c): c is string => !!c);
  const value = (name: string) =>
    set
      .find((c) => c.startsWith(`${name}=`))
      ?.split(";")[0]
      ?.slice(name.length + 1) ?? "";
  expect(value(SESSION_COOKIE)).not.toBe("");
  return {
    cookie: `${SESSION_COOKIE}=${value(SESSION_COOKIE)}; ${CSRF_COOKIE}=${value(CSRF_COOKIE)}`,
    csrf: value(CSRF_COOKIE),
  };
}

/** The token of a set-password link. */
const tokenOf = (url: string) => new URL(url).searchParams.get("token") ?? "";

describe("the instance admin's user management", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
  });

  /** A memory instance with the legacy fixtures, passwords, and the first admin, signed in. */
  async function start() {
    let now = Date.parse("2026-10-29T10:00:00.000Z");
    const config = loadConfig({
      NODE_ENV: "test",
      LOG_LEVEL: "silent",
      USER_DIRECTORY: "local",
      AUTH_METHODS: "password",
      MEMORY_SEED: "legacy-fixtures",
      PUBLIC_BASE_URL: "https://studio.example.com",
      SESSION_SECRET: "a-test-only-session-secret-of-32-chars-or-more",
      ADMIN_EMAIL,
      ADMIN_PASSWORD,
    });
    const providers = await createProviders(config);
    const app = await buildApp(config, providers, { now: () => now });
    apps.push(app);
    const login = (email: string, password: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/password/login",
        payload: { email, password },
      });
    const as = (
      session: Session | null,
      method: "GET" | "POST" | "PATCH" | "DELETE",
      url: string,
      payload?: Record<string, unknown>,
    ) =>
      app.inject({
        method,
        url: `/api/v1${url}`,
        headers: session ? { cookie: session.cookie, "x-csrf-token": session.csrf } : {},
        ...(payload !== undefined && { payload }),
      });
    const setPassword = (token: string, password: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/auth/password-link",
        payload: { token, password },
      });
    // The first admin changes the password from the settings, as it must.
    const first = sessionOf(await login(ADMIN_EMAIL, ADMIN_PASSWORD));
    const changed = await as(first, "POST", "/me/password", {
      currentPassword: ADMIN_PASSWORD,
      newPassword: "the admin's own password",
    });
    expect(changed.statusCode).toBe(204);
    const admin = sessionOf(changed);
    /** Creates a user, sets the password with the link, signs in; returns the user and session. */
    const newUser = async (name: string, instanceRole: "admin" | "user" = "user") => {
      const email = `${name.toLowerCase()}@example.com`;
      const created = await as(admin, "POST", "/admin/users", {
        email,
        displayName: name,
        instanceRole,
      });
      expect(created.statusCode).toBe(201);
      const body = created.json<{ user: { id: string }; link: { url: string } }>();
      expect((await setPassword(tokenOf(body.link.url), NEW_PASSWORD)).statusCode).toBe(204);
      const signedIn = await login(email, NEW_PASSWORD);
      expect(signedIn.statusCode).toBe(204);
      return { id: body.user.id, email, session: sessionOf(signedIn) };
    };
    return {
      app,
      accounts: providers.accounts!,
      admin,
      login,
      as,
      setPassword,
      newUser,
      advance: (ms: number) => {
        now += ms;
      },
    };
  }

  it("lists the site's block (hosted sign-in) apart from the status", async () => {
    const { admin, as, accounts } = await start();
    const blocked = await accounts.createAccount({
      id: "aaaaaaaa-0000-4000-8000-0000000000b1",
      email: "blake@example.com",
      displayName: "Blake",
      instanceRole: "user",
      status: "active",
      passwordHash: null,
      mustChangePassword: false,
      siteBlocked: true,
      createdAt: "2026-10-29T10:00:00.000Z",
    });
    const listed = await as(admin, "GET", "/admin/users");
    const items = listed.json<{ items: { id: string; status: string; siteBlocked: boolean }[] }>()
      .items;
    expect(items).toContainEqual(
      expect.objectContaining({ id: blocked.user.id, status: "active", siteBlocked: true }),
    );
    expect(items.filter((item) => item.siteBlocked)).toHaveLength(1);
  });

  it("creates a user with a one-time link that sets the password and makes them active", async () => {
    const { admin, as, setPassword, login } = await start();
    const created = await as(admin, "POST", "/admin/users", {
      email: "Nina@Example.com",
      displayName: "Nina",
    });
    expect(created.statusCode).toBe(201);
    const body = created.json<{
      user: { id: string };
      link: { url: string; expiresAt: string };
    }>();
    expect(created.headers.location).toBe(`/api/v1/admin/users/${body.user.id}`);
    expect(body.user).toMatchObject({
      email: "nina@example.com",
      displayName: "Nina",
      instanceRole: "user",
      status: "invited",
      hasPassword: false,
      siteBlocked: false,
      pendingLink: { purpose: "invitation", expiresAt: "2026-11-05T10:00:00.000Z" },
      lastSignInAt: null,
      createdAt: "2026-10-29T10:00:00.000Z",
    });
    // 128 random bits, base64url.
    expect(body.link.url).toMatch(
      /^https:\/\/studio\.example\.com\/set-password\?token=[A-Za-z0-9_-]{22}$/,
    );
    expect(body.link.expiresAt).toBe("2026-11-05T10:00:00.000Z");

    const listed = await as(admin, "GET", "/admin/users");
    expect(listed.statusCode).toBe(200);
    expect(listed.json<{ items: { email: string; status: string }[] }>().items).toContainEqual(
      expect.objectContaining({ email: "nina@example.com", status: "invited" }),
    );

    expect((await login("nina@example.com", NEW_PASSWORD)).statusCode).toBe(401);
    expect((await setPassword(tokenOf(body.link.url), NEW_PASSWORD)).statusCode).toBe(204);
    expect((await login("nina@example.com", NEW_PASSWORD)).statusCode).toBe(204);
    const used = await setPassword(tokenOf(body.link.url), "another long password");
    expect(used.statusCode).toBe(410);
    expect(used.json()).toMatchObject({ code: "link-invalid" });

    const again = await as(admin, "POST", "/admin/users", {
      email: "NINA@example.com",
      displayName: "Nina again",
    });
    expect(again.statusCode).toBe(409);
    expect(again.json()).toMatchObject({ code: "email-taken" });
  });

  it("signs the user in with the password set from a link (S19), unless disabled", async () => {
    const { admin, as, setPassword } = await start();
    const created = await as(admin, "POST", "/admin/users", {
      email: "joiner@example.com",
      displayName: "Joiner",
    });
    const body = created.json<{ user: { id: string }; link: { url: string } }>();
    const joined = await setPassword(tokenOf(body.link.url), NEW_PASSWORD);
    expect(joined.statusCode).toBe(204);
    const me = await as(sessionOf(joined), "GET", "/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ email: "joiner@example.com", mustChangePassword: false });

    // A disabled user's link still sets the password, but signs nobody in.
    await as(admin, "PATCH", `/admin/users/${body.user.id}`, { status: "disabled" });
    const reset = await as(admin, "POST", `/admin/users/${body.user.id}/reset-link`);
    const disabled = await setPassword(
      tokenOf(reset.json<{ url: string }>().url),
      "a disabled user's password",
    );
    expect(disabled.statusCode).toBe(204);
    expect(disabled.headers["set-cookie"]).toBeUndefined();
  });

  it("answers 410 for a link after its 7 days", async () => {
    const { admin, as, setPassword, advance } = await start();
    const created = await as(admin, "POST", "/admin/users", {
      email: "late@example.com",
      displayName: "Late",
    });
    advance(7 * DAY + 1);
    const late = await setPassword(
      tokenOf(created.json<{ link: { url: string } }>().link.url),
      NEW_PASSWORD,
    );
    expect(late.statusCode).toBe(410);
  });

  it("lists the users by email in pages, with their last sign-in", async () => {
    const { admin, as, newUser } = await start();
    const { email } = await newUser("Pia");
    const all: { email: string; lastSignInAt: string | null }[] = [];
    let cursor: string | null = null;
    do {
      const page = await as(
        admin,
        "GET",
        `/admin/users?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      expect(page.statusCode).toBe(200);
      const body = page.json<{ items: typeof all; nextCursor: string | null }>();
      expect(body.items.length).toBeLessThanOrEqual(2);
      all.push(...body.items);
      cursor = body.nextCursor;
    } while (cursor !== null);
    const emails = all.map((user) => user.email);
    expect(emails).toEqual([...emails].sort());
    expect(new Set(emails).size).toBe(emails.length);
    expect(all.find((user) => user.email === email)?.lastSignInAt).toBe("2026-10-29T10:00:00.000Z");
    expect(emails).toContain("instance-admin@example.com");
  });

  it("narrows the list by email, name and instance role, ignoring case", async () => {
    const { admin, as } = await start();
    const create = (email: string, displayName: string, instanceRole: "admin" | "user") =>
      as(admin, "POST", "/admin/users", { email, displayName, instanceRole });
    await create("ann.lee@north.test", "Ann Lee", "user");
    await create("bob@north.test", "Bob Annan", "admin");
    await create("cy@south.test", "Cy", "user");
    const emails = async (query: string) => {
      const page = await as(admin, "GET", `/admin/users?${query}`);
      expect(page.statusCode).toBe(200);
      return page.json<{ items: { email: string }[] }>().items.map((user) => user.email);
    };

    expect(await emails("email=NORTH")).toEqual(["ann.lee@north.test", "bob@north.test"]);
    expect(await emails("name=ann")).toEqual(["ann.lee@north.test", "bob@north.test"]);
    expect(await emails("name=ann&instanceRole=admin")).toEqual(["bob@north.test"]);
    expect(await emails("email=south&name=ann")).toEqual([]);
    const users = await emails("instanceRole=user");
    expect(users).toEqual(expect.arrayContaining(["ann.lee@north.test", "cy@south.test"]));
    expect(users).not.toContain("bob@north.test");

    // A cursor goes on within the same filters.
    const first = await as(admin, "GET", "/admin/users?email=north&limit=1");
    const { items, nextCursor } = first.json<{
      items: { email: string }[];
      nextCursor: string | null;
    }>();
    expect(items.map((user) => user.email)).toEqual(["ann.lee@north.test"]);
    expect(await emails(`email=north&limit=1&cursor=${encodeURIComponent(nextCursor!)}`)).toEqual([
      "bob@north.test",
    ]);

    expect((await as(admin, "GET", "/admin/users?instanceRole=owner")).statusCode).toBe(400);
  });

  it("refuses the admin operations to a user who is not an instance admin", async () => {
    const { as, newUser } = await start();
    const { session } = await newUser("Uma");
    const refused = await as(session, "GET", "/admin/users");
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({ code: "forbidden" });
    expect((await as(null, "GET", "/admin/users")).statusCode).toBe(401);
    const create = await as(session, "POST", "/admin/users", {
      email: "x@example.com",
      displayName: "X",
    });
    expect(create.statusCode).toBe(403);
    // The destructive ones too, on a real user, so a 404 cannot hide a missing check.
    const { id: target } = await newUser("Tia");
    for (const [method, url, payload] of [
      ["PATCH", `/admin/users/${target}`, { status: "disabled" }],
      ["DELETE", `/admin/users/${target}`, undefined],
      ["POST", `/admin/users/${target}/reset-link`, undefined],
      ["GET", `/admin/users/${target}/identities`, undefined],
      ["DELETE", `/admin/users/${target}/identities/github/1`, undefined],
    ] as const) {
      const refusedWrite = await as(session, method, url, payload);
      expect(refusedWrite.statusCode).toBe(403);
      expect(refusedWrite.json()).toMatchObject({ code: "forbidden" });
    }
  });

  it("disables a user (their session ends), and enables them again", async () => {
    const { admin, as, login, newUser } = await start();
    const { id, email, session } = await newUser("Dora");
    const disabled = await as(admin, "PATCH", `/admin/users/${id}`, { status: "disabled" });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ status: "disabled" });
    expect((await as(session, "GET", "/me")).statusCode).toBe(401);
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(401);

    const enabled = await as(admin, "PATCH", `/admin/users/${id}`, { status: "active" });
    expect(enabled.json()).toMatchObject({ status: "active" });
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(204);
    expect(
      (await as(admin, "PATCH", `/admin/users/${crypto.randomUUID()}`, { status: "active" }))
        .statusCode,
    ).toBe(404);
  });

  it("makes another admin, and never takes the last active admin away", async () => {
    const { admin, as, newUser } = await start();
    const list = await as(admin, "GET", "/admin/users");
    const me = list
      .json<{ items: { id: string; email: string }[] }>()
      .items.find((user) => user.email === ADMIN_EMAIL)!;
    // The seed's admin counts too: disable it, so the first admin is the only active one.
    const seedAdmin = "11111111-0000-4000-8000-a00000000007";
    expect(
      (await as(admin, "PATCH", `/admin/users/${seedAdmin}`, { status: "disabled" })).statusCode,
    ).toBe(200);

    for (const patch of [{ instanceRole: "user" }, { status: "disabled" }]) {
      const refused = await as(admin, "PATCH", `/admin/users/${me.id}`, patch);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ code: "last-instance-admin" });
    }
    const deleted = await as(admin, "DELETE", `/admin/users/${me.id}`);
    expect(deleted.statusCode).toBe(409);

    const { id, session } = await newUser("Abe");
    const promoted = await as(admin, "PATCH", `/admin/users/${id}`, { instanceRole: "admin" });
    expect(promoted.json()).toMatchObject({ instanceRole: "admin" });
    // The promotion reaches Abe's session at once on this server.
    expect((await as(session, "GET", "/admin/users")).statusCode).toBe(200);
    expect(
      (await as(admin, "PATCH", `/admin/users/${me.id}`, { instanceRole: "user" })).statusCode,
    ).toBe(200);
  });

  it("resets a password: the session, the old password and the linked sign-ins end", async () => {
    const { admin, as, accounts, login, setPassword, newUser } = await start();
    const { id, email, session } = await newUser("Rex");
    await accounts.linkIdentity({
      provider: "github",
      subject: "rex-at-github",
      userId: id,
      email,
      emailVerified: true,
      createdAt: "2026-10-29T10:00:00.000Z",
    });
    const reset = await as(admin, "POST", `/admin/users/${id}/reset-link`);
    expect(await accounts.accountByIdentity("github", "rex-at-github")).toBeNull();
    expect((await as(admin, "GET", `/admin/users/${id}/identities`)).json()).toEqual({ items: [] });
    expect(reset.statusCode).toBe(201);
    const link = reset.json<{ url: string; expiresAt: string }>();
    expect(link.url).toMatch(/\/set-password\?token=[A-Za-z0-9_-]{22}$/);
    expect((await as(session, "GET", "/me")).statusCode).toBe(401);
    expect((await login(email, NEW_PASSWORD)).statusCode).toBe(401);
    expect((await setPassword(tokenOf(link.url), "Rex's brand new password")).statusCode).toBe(204);
    expect((await login(email, "Rex's brand new password")).statusCode).toBe(204);
    expect(
      (await as(admin, "POST", `/admin/users/${crypto.randomUUID()}/reset-link`)).statusCode,
    ).toBe(404);
  });

  it("deletes a user with their personal surveys", async () => {
    const { admin, as, newUser } = await start();
    const { id, session } = await newUser("Del");
    const survey = await as(session, "POST", "/surveys", { name: "Del's survey" });
    expect(survey.statusCode).toBe(201);
    const surveyId = survey.json<{ id: string }>().id;

    expect((await as(admin, "DELETE", `/admin/users/${id}`)).statusCode).toBe(204);
    expect((await as(session, "GET", "/me")).statusCode).toBe(401);
    expect((await as(admin, "GET", `/surveys/${surveyId}`)).statusCode).toBe(404);
    const users = (await as(admin, "GET", "/admin/users")).json<{ items: { id: string }[] }>();
    expect(users.items.map((user) => user.id)).not.toContain(id);
    expect((await as(admin, "DELETE", `/admin/users/${id}`)).statusCode).toBe(404);
  });

  it("refuses an admin's reset of their own password, which would end the session", async () => {
    const { admin, as } = await start();
    const me = (await as(admin, "GET", "/me")).json<{ id: string }>();
    const refused = await as(admin, "POST", `/admin/users/${me.id.toUpperCase()}/reset-link`);
    expect(refused.statusCode).toBe(403);
    expect(refused.json()).toMatchObject({
      code: "forbidden",
      detail:
        "You cannot reset your own password. Change it in your account, or ask another admin.",
    });
    expect((await as(admin, "GET", "/me")).statusCode).toBe(200);
  });

  it("shows whether a user has a password and a pending link: a reset user is not just active", async () => {
    const { admin, as, login, newUser, advance } = await start();
    const { id } = await newUser("Ria");
    const ria = async (session = admin) =>
      (await as(session, "GET", "/admin/users?limit=200"))
        .json<{ items: { id: string }[] }>()
        .items.find((user) => user.id === id);
    expect(await ria()).toMatchObject({ status: "active", hasPassword: true, pendingLink: null });

    const reset = await as(admin, "POST", `/admin/users/${id}/reset-link`);
    const pending = {
      status: "active",
      hasPassword: false,
      pendingLink: { purpose: "reset", expiresAt: reset.json<{ expiresAt: string }>().expiresAt },
    };
    expect(await ria()).toMatchObject(pending);
    // The other answers that carry the user show it too.
    const patched = await as(admin, "PATCH", `/admin/users/${id}`, { instanceRole: "user" });
    expect(patched.json()).toMatchObject(pending);

    advance(7 * DAY + 1);
    // The admin's session has expired meanwhile: a new one.
    const later = sessionOf(await login(ADMIN_EMAIL, "the admin's own password"));
    expect(await ria(later)).toMatchObject({ hasPassword: false, pendingLink: null });
  });

  it("lists a user's linked sign-ins, and unlinks one: it no longer signs in, sessions end", async () => {
    const { admin, as, accounts, newUser } = await start();
    const { id, email, session } = await newUser("Lin");
    const other = await newUser("Ola");
    const linkedAt = "2026-10-30T08:00:00.000Z";
    const link = (provider: "github" | "google", subject: string, userId = id) =>
      accounts.linkIdentity({
        provider,
        subject,
        userId,
        email: provider === "github" ? email.toUpperCase() : null,
        emailVerified: provider === "github",
        createdAt: linkedAt,
      });
    // A subject with a slash and a space reaches the server URL-encoded.
    const odd = "g/1 2";
    await link("google", odd);
    await link("github", "583231");
    await link("github", "ola-at-github", other.id);

    const listed = await as(admin, "GET", `/admin/users/${id}/identities`);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      items: [
        { provider: "github", subject: "583231", email, linkedAt },
        { provider: "google", subject: odd, email: null, linkedAt },
      ],
    });

    const unlink = (userId: string, provider: string, subject: string) =>
      as(
        admin,
        "DELETE",
        `/admin/users/${userId}/identities/${provider}/${encodeURIComponent(subject)}`,
      );
    expect((await unlink(id, "google", odd)).statusCode).toBe(204);
    expect(await accounts.accountByIdentity("google", odd)).toBeNull();
    expect((await as(session, "GET", "/me")).statusCode).toBe(401);
    expect(
      (await as(admin, "GET", `/admin/users/${id}/identities`)).json<{ items: unknown[] }>().items,
    ).toHaveLength(1);

    // Gone already, another user's, an unknown user: 404, and nothing else changes.
    for (const refused of [
      await unlink(id, "google", odd),
      await unlink(id, "github", "ola-at-github"),
      await unlink(crypto.randomUUID(), "github", "583231"),
    ]) {
      expect(refused.statusCode).toBe(404);
      expect(refused.json()).toMatchObject({ code: "not-found" });
    }
    expect((await accounts.accountByIdentity("github", "ola-at-github"))?.user.id).toBe(other.id);
    expect((await as(other.session, "GET", "/me")).statusCode).toBe(200);
    expect(
      (await as(admin, "GET", `/admin/users/${crypto.randomUUID()}/identities`)).statusCode,
    ).toBe(404);
    expect((await unlink(id, "twitter", "1")).statusCode).toBe(400);
  });

  it("lets an instance admin see and manage every project", async () => {
    const { admin, as, newUser } = await start();
    const mine = await as(admin, "GET", "/projects");
    expect(mine.json<{ items: unknown[] }>().items).toEqual([]);
    const all = await as(admin, "GET", "/projects?scope=all");
    expect(all.statusCode).toBe(200);
    expect(all.json<{ items: { id: string; role: string }[] }>().items).toContainEqual(
      expect.objectContaining({ id: PROJECT_A_ID, role: "admin" }),
    );
    expect((await as(admin, "GET", `/projects/${PROJECT_A_ID}`)).json()).toMatchObject({
      role: "admin",
    });
    const renamed = await as(admin, "PATCH", `/projects/${PROJECT_A_ID}`, { name: "Renamed" });
    expect(renamed.statusCode).toBe(200);
    expect(renamed.json()).toMatchObject({ name: "Renamed", role: "admin" });
    expect((await as(admin, "GET", `/projects/${PROJECT_A_ID}/members`)).statusCode).toBe(200);

    const { session } = await newUser("Ned");
    expect((await as(session, "GET", "/projects?scope=all")).statusCode).toBe(403);
    expect((await as(session, "GET", `/projects/${PROJECT_A_ID}`)).statusCode).toBe(404);
  });
});

describe("the admin service's writes", () => {
  const instanceAdmin: RequestUser = {
    id: "11111111-0000-4000-8000-a00000000007",
    displayName: "Ivy",
    email: "ivy@example.com",
    avatarUrl: null,
    instanceRole: "admin",
    scope: { kind: "all" },
  };

  /** A service over memory accounts with two active admins and one user, Una. */
  async function serviceWith(
    eraseAccount: EraseAccount,
    wrap = (a: LocalAccountStore) => a,
    edition: Pick<AdminServiceOptions, "hosted" | "passwordSignIn"> = {},
  ) {
    const { accounts } = createMemoryLocalAccounts();
    const make = (id: string, email: string, instanceRole: "admin" | "user") =>
      accounts.createAccount({
        id,
        email,
        displayName: email,
        instanceRole,
        status: "active",
        passwordHash: "$argon2id$x",
        mustChangePassword: false,
        createdAt: "2026-10-29T10:00:00.000Z",
      });
    await make(instanceAdmin.id, instanceAdmin.email, "admin");
    await make(crypto.randomUUID(), "second-admin@example.com", "admin");
    const una = await make(crypto.randomUUID(), "una@example.com", "user");
    const store = wrap(accounts);
    const service = createAdminService({
      publicBaseUrl: "https://studio.example.com",
      accounts: store,
      sessionCheck: createSessionCheck({ accounts: store }),
      eraseAccount,
      ...edition,
    });
    return { accounts, service, una };
  }

  const summary = (userId: string) => ({
    userId,
    surveysDeleted: 0,
    projectsLeft: 0,
    projectsDeleted: 0,
    adminsPromoted: 0,
    uploadsDeleted: 0,
  });

  it("disables the account before it erases the user's data", async () => {
    const seen: string[] = [];
    const { accounts, service, una } = await serviceWith(async (userId) => {
      seen.push((await accounts.account(userId))?.status ?? "gone");
      return summary(userId);
    });
    await service.delete(instanceAdmin, una.user.id);
    expect(seen).toEqual(["disabled"]);
    expect(await accounts.account(una.user.id)).toBeNull();
  });

  it("leaves the account disabled, its sessions ended, when the erasure fails", async () => {
    const { accounts, service, una } = await serviceWith(() =>
      Promise.reject(new Error("the store is down")),
    );
    await expect(service.delete(instanceAdmin, una.user.id)).rejects.toThrow("the store is down");
    expect(await accounts.account(una.user.id)).toMatchObject({
      status: "disabled",
      sessionEpoch: 1,
    });
  });

  it("erases nothing of the last active admin", async () => {
    const erase = vi.fn((userId: string) => Promise.resolve(summary(userId)));
    const { accounts, service } = await serviceWith(erase);
    const second = await accounts.accountByEmail("second-admin@example.com");
    await accounts.updateAccount(second!.user.id, { status: "disabled" });
    await expect(service.delete(instanceAdmin, instanceAdmin.id)).rejects.toMatchObject({
      code: "last-instance-admin",
    });
    expect(erase).not.toHaveBeenCalled();
    expect(await accounts.account(instanceAdmin.id)).toMatchObject({ status: "active" });
  });

  it("creates a user and the invitation link in one write", async () => {
    const createPasswordLink = vi.fn(() => Promise.reject(new Error("a second write")));
    const { accounts, service } = await serviceWith(
      (userId) => Promise.resolve(summary(userId)),
      (store) => ({ ...store, createPasswordLink }),
    );
    const created = await service.create(instanceAdmin, {
      email: "nia@example.com",
      displayName: "Nia",
    });
    expect(createPasswordLink).not.toHaveBeenCalled();
    expect(
      (await accounts.pendingPasswordLinks("2026-10-29T10:00:00.000Z")).get(created.user.id),
    ).toEqual({ purpose: "invitation", expiresAt: created.link.expiresAt });
  });

  describe("a surveyjs.io sign-in on the hosted edition (ADR 0043)", () => {
    const erase = (userId: string) => Promise.resolve(summary(userId));
    const SUBJECT = "11111111-0000-4000-8000-00000000a001";

    /** Una with a linked surveyjs.io sign-in and a GitHub one. */
    async function linked(edition: Pick<AdminServiceOptions, "hosted" | "passwordSignIn">) {
      const env = await serviceWith(erase, undefined, edition);
      for (const [provider, subject] of [
        ["surveyjs", SUBJECT],
        ["github", "una-at-github"],
      ] as const) {
        await env.accounts.linkIdentity({
          provider,
          subject,
          userId: env.una.user.id,
          email: env.una.user.email,
          emailVerified: true,
          createdAt: "2026-10-30T08:00:00.000Z",
        });
      }
      return env;
    }

    it("refuses to unlink the surveyjs.io sign-in; other sign-ins unlink", async () => {
      const { accounts, service, una } = await linked({ hosted: true });
      await expect(
        service.unlinkIdentity(instanceAdmin, una.user.id, "surveyjs", SUBJECT),
      ).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
        detail: "A surveyjs.io sign-in cannot be unlinked on the hosted edition.",
      });
      expect((await accounts.accountByIdentity("surveyjs", SUBJECT))?.user.id).toBe(una.user.id);
      expect((await accounts.account(una.user.id))?.sessionEpoch).toBe(0);
      await service.unlinkIdentity(instanceAdmin, una.user.id, "github", "una-at-github");
      expect(await accounts.accountByIdentity("github", "una-at-github")).toBeNull();
    });

    it("refuses a password reset when password sign-in is off, and changes nothing", async () => {
      const { accounts, service, una } = await linked({ hosted: true, passwordSignIn: false });
      await expect(service.resetLink(instanceAdmin, una.user.id)).rejects.toMatchObject({
        status: 403,
        code: "forbidden",
        detail:
          "Password sign-in is not enabled on this instance: a reset would only remove the user's linked sign-ins.",
      });
      expect(await accounts.listIdentities(una.user.id)).toHaveLength(2);
      expect(await accounts.account(una.user.id)).toMatchObject({
        passwordHash: "$argon2id$x",
        sessionEpoch: 0,
      });
    });

    it("resets a password on hosted when password sign-in is on", async () => {
      const { service, una } = await linked({ hosted: true, passwordSignIn: true });
      expect((await service.resetLink(instanceAdmin, una.user.id)).url).toContain("token=");
    });

    it("self-hosted: unlinks a surveyjs.io sign-in and resets without password sign-in, as before", async () => {
      const { accounts, service, una } = await linked({ passwordSignIn: false });
      await service.unlinkIdentity(instanceAdmin, una.user.id, "surveyjs", SUBJECT);
      expect(await accounts.accountByIdentity("surveyjs", SUBJECT)).toBeNull();
      expect((await service.resetLink(instanceAdmin, una.user.id)).url).toContain("token=");
      expect(await accounts.listIdentities(una.user.id)).toEqual([]);
    });
  });
});
