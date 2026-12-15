/**
 * The greeting module's logic. Pure: no config, no files, so the test and the
 * server can both use it without a data directory.
 */
export interface GreetingConfig {
  /** Who is greeted. */
  name: string;
  /** Upper case. */
  shout: boolean;
}

export const GREETING_DEFAULTS: GreetingConfig = { name: "world", shout: false };

/** The module's settings with the defaults filled in. `block` is the `greeting` block of the config. */
export function greetingSettings(block: Partial<GreetingConfig> = {}): GreetingConfig {
  return { ...GREETING_DEFAULTS, ...block };
}

export function composeGreeting(settings: GreetingConfig): string {
  const text = `Hello, ${settings.name.trim() || GREETING_DEFAULTS.name}!`;
  return settings.shout ? text.toUpperCase() : text;
}

/** The longest line the agent may save. */
export const NOTE_MAX = 120;

/** The line as it is stored: one line, trimmed, cut at the limit. Empty when there is nothing to store. */
export function cleanNote(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
}
