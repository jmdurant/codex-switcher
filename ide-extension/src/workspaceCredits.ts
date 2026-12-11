/** Only decline the workspace-refill choice, never a generic confirmation. */
export function workspaceCreditsDialog(text: string, viewport: string): boolean {
  return /Your workspace is out of credits\.\s+Ask your workspace owner to refill in order to continue\./i.test(text) &&
    /Usage limit reached/i.test(viewport) &&
    /(?:^|\n)\s*(?:[›❯>]\s*)?2[.)]\s*No\s*\(default\)\s*\(n\)/i.test(viewport);
}
