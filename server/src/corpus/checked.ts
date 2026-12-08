// What a reader is told about how a corpus fact was checked: against which tool version, and how old it is once its
// re-test date has passed. `aa doctor` uses retestList to find facts checked against another plugin version.

import type { Entry } from './types.js';

const DAY = 86_400_000;

/** One sentence: when the fact was checked and against what, or that the version was not recorded. */
export function checkedNote(e: Entry): string {
  const c = e.checked_with;
  if (!c) return `Checked ${e.last_checked}; version not recorded.`;
  const tool = c.plugin ? `${c.cli} plugin ${c.plugin}` : c.cli;
  return `Checked ${e.last_checked} against ${tool} ${c.version} (${c.service}).`;
}

/** The age of a fact that is past its re-test date, in a sentence the model reads; null when it is not past it or has no date. */
export function ageNote(e: Entry, now: Date): string | null {
  const by = e.retest?.by;
  if (!by || now.getTime() < Date.parse(`${by}T23:59:59Z`)) return null;
  const days = Math.floor((now.getTime() - Date.parse(`${e.last_checked}T00:00:00Z`)) / DAY);
  return `This fact is past its re-test date (${by}): it was checked ${days} days ago, on ${e.last_checked}. It may be out of date; say so when you use it.`;
}

export type Retest = { id: string; plugin: string; checked: string; installed: string };

/**
 * The facts to re-test: they ask for it on a version change, name an ibmcloud plugin, and the installed version of that
 * plugin is not the one recorded. A plugin that is not installed has nothing to compare, so it is not listed.
 */
export function retestList(entries: Entry[], installed: Map<string, string>): Retest[] {
  const out: Retest[] = [];
  for (const e of entries) {
    const c = e.checked_with;
    if (!e.retest?.on_version_change || !c?.plugin) continue;
    const now = installed.get(c.plugin);
    if (now !== undefined && now !== c.version) out.push({ id: e.id, plugin: c.plugin, checked: c.version, installed: now });
  }
  return out;
}
