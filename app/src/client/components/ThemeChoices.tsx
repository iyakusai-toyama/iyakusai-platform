import { storeTheme, THEME_CHOICES, THEME_LABELS, THEME_NOTES, useTheme } from '../theme';

/**
 * The list of colour themes (2026-12-10), shared by 設定 › 画面の色 and the header's colour menu. A choice takes effect
 * at once, with no save; the arrow keys step through the list, so the page can be compared theme by theme. Each radio
 * is named by the theme alone (its note is the description), so 「ライト」 does not also match 「ライト（やわらか）」's note.
 * `name` keeps the two lists' radios apart when both are on the page.
 */
export function ThemeChoices({ name, className = '' }: { name: string; className?: string }) {
  const theme = useTheme();
  return (
    <fieldset className={`theme-list ${className}`.trim()}>
      <legend className="sr-only">画面の色</legend>
      {THEME_CHOICES.map((key) => (
        <label key={key} className="theme-option">
          <input
            type="radio"
            name={name}
            value={key}
            checked={theme === key}
            onChange={() => storeTheme(key)}
            aria-labelledby={`${name}-${key}-name`}
            aria-describedby={`${name}-${key}-note`}
          />
          <span className={`theme-dot theme-dot-${key}`} aria-hidden="true" />
          <span>
            <span id={`${name}-${key}-name`} className="theme-option-name">
              {THEME_LABELS[key]}
            </span>
            <span id={`${name}-${key}-note`} className="theme-option-note">
              {THEME_NOTES[key]}
            </span>
          </span>
        </label>
      ))}
    </fieldset>
  );
}
