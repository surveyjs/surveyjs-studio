import { createFileRoute } from "@tanstack/react-router";

/**
 * The instance admin's Users page (`/admin/users`): the page component is in users.lazy.tsx. It
 * loads no users up front: the admin searches for them.
 */
export const Route = createFileRoute("/_private/admin/users")({});
