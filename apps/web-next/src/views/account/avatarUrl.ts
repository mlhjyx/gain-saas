/** Older account and team responses can omit the profile photo. */
export function avatarUrl(person: object | null | undefined): string | undefined {
  return person && 'avatarUrl' in person && typeof person.avatarUrl === 'string'
    ? person.avatarUrl.trim() || undefined
    : undefined;
}
