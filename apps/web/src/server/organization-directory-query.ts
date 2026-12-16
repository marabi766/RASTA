import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

export const DIRECTORY_PREFIX = '/v1/users/organization-directory/';
export const directoryCursor = z.string().regex(/^[A-Za-z0-9_-]{1,90}$/);
export const directoryQuery = z.strictObject({
  membersAfter: directoryCursor.optional(),
  pendingAfter: directoryCursor.optional(),
});
export type DirectoryQuery = z.infer<typeof directoryQuery>;

export function directorySearch(query: DirectoryQuery): string {
  const params = new URLSearchParams();
  if (query.membersAfter !== undefined) params.set('membersAfter', query.membersAfter);
  if (query.pendingAfter !== undefined) params.set('pendingAfter', query.pendingAfter);
  const search = params.toString();
  return search ? '?' + search : '';
}

export function isDirectoryRead(pathname: string, search: string): boolean {
  if (!pathname.startsWith(DIRECTORY_PREFIX)) return false;
  const id = organizationIdSchema.safeParse(pathname.slice(DIRECTORY_PREFIX.length));
  const query = directoryQuery.safeParse(Object.fromEntries(new URLSearchParams(search)));
  return id.success && query.success && search === directorySearch(query.data);
}
