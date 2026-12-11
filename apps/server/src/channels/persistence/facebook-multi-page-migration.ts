/** CH-15：空间级 Facebook 多 Page 试点开关。P0 空间保持单目标规则。 */
export const facebookMultiPageMigration = String.raw`
ALTER TABLE channels.workspace_bindings
  ADD COLUMN IF NOT EXISTS facebook_multi_page_enabled boolean NOT NULL DEFAULT false;
`;
