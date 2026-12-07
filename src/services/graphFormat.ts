/** `Name <address>` when both exist, so replies can be addressed. */
export function formatMailbox(entry: { name?: string; address?: string } | undefined): string {
  const name = entry?.name?.trim() ?? "";
  const address = entry?.address?.trim() ?? "";
  if (name && address && name.toLowerCase() !== address.toLowerCase()) return `${name} <${address}>`;
  return name || address;
}
