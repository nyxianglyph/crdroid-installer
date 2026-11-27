// Progress of an interrupted install, so a reload can continue it.

import type { InstallState } from "../../../core/installer";

const STATE_KEY = "wf-install-state";

export function saveInstallState(s: InstallState | null) {
  try {
    if (s) localStorage.setItem(STATE_KEY, JSON.stringify(s));
    else localStorage.removeItem(STATE_KEY);
  } catch {
    /* private mode */
  }
}

export function loadInstallState(): InstallState | null {
  try {
    const v = localStorage.getItem(STATE_KEY);
    return v ? (JSON.parse(v) as InstallState) : null;
  } catch {
    return null;
  }
}
