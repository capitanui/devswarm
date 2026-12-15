import { ShellIcons } from "./icons";
import { DENSITIES, THEME_CHOICES, densityLabel, nextThemeChoice, themeLabel, type Density, type ThemeChoice } from "./theme";

const ICON = { system: ShellIcons.system, light: ShellIcons.sun, dark: ShellIcons.moon } as const;

/** The three theme choices as a radio group (Settings → Appearance). */
export function ThemeSwitch({ choice, onChange }: { choice: ThemeChoice; onChange: (next: ThemeChoice) => void }) {
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Theme">
      {THEME_CHOICES.map((c) => (
        <button key={c} type="button" role="radio" aria-checked={c === choice} className={`theme-opt${c === choice ? " is-on" : ""}`} onClick={() => onChange(c)}>
          {ICON[c]}
          <span>{themeLabel(c)}</span>
        </button>
      ))}
    </div>
  );
}

/** One button that steps through the choices (the status strip). */
export function ThemeButton({ choice, onChange }: { choice: ThemeChoice; onChange: (next: ThemeChoice) => void }) {
  const next = nextThemeChoice(choice);
  return (
    <button type="button" className="strip-btn" onClick={() => onChange(next)} title={`Theme: ${themeLabel(choice)}. Switch to ${themeLabel(next).toLowerCase()}.`} aria-label={`Theme: ${themeLabel(choice)}. Switch to ${themeLabel(next).toLowerCase()}.`}>
      {ICON[choice]}
    </button>
  );
}

/** The two densities as a radio group (Settings → Appearance). */
export function DensitySwitch({ density, onChange }: { density: Density; onChange: (next: Density) => void }) {
  return (
    <div className="theme-switch" role="radiogroup" aria-label="Density">
      {DENSITIES.map((d) => (
        <button key={d} type="button" role="radio" aria-checked={d === density} className={`theme-opt${d === density ? " is-on" : ""}`} onClick={() => onChange(d)}>
          <span>{densityLabel(d)}</span>
        </button>
      ))}
    </div>
  );
}
