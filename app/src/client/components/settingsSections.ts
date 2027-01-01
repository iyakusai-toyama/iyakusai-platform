// The settings' address parts (2026-12-18, #315): apart from the settings' screens, so the app's routes read them
// without loading the tab's code. The public demo's recording visits each part (scripts/pages-demo/record.mjs, which
// Node runs without a build: only `import type` in this file).

/**
 * The parts of the settings (2026-11-06), in the order of the list (its groups: SettingsNav.tsx). One part is shown at
 * a time, beside the list on a PC and in place of it on a phone (../docs/ui-guidelines.md §6): before, every part was
 * on one page, some 20,000px long for an access administrator, with five lists of every member one after another.
 */
export const SETTINGS_SECTIONS = ['account', 'mfa', 'card', 'notifications', 'theme', 'signature', 'availability', 'mcp', 'managers', 'mail', 'line', 'accounting', 'rental', 'siteroles', 'assignments', 'roles', 'names', 'registration', 'loginmail', 'mfaadmin', 'login', 'screens', 'oidc', 'features', 'featureconfig', 'dayof', 'connect', 'bank', 'rollover', 'system', 'watch', 'update', 'claude', 'directory'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** The groups of the list, in its order; their names are in SettingsNav.tsx. */
export type SettingsGroup = 'self' | 'grants' | 'members' | 'ops' | 'system';

/** One item of the list. */
export interface NavPart {
  key: SettingsSection;
  group: SettingsGroup;
  label: string;
  /** What the part is for (settingsHelp.ts), opened with the ? beside it and read by the search. */
  help?: string;
}

export function parseSettingsSection(value: string | undefined): SettingsSection | null {
  return SETTINGS_SECTIONS.find((section) => section === value) ?? null;
}
