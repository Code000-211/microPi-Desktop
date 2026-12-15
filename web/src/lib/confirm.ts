/**
 * Shared confirmation-bypass modifier.
 *
 * Destructive UI actions (deleting a chat, discarding changes, ...) ask for a
 * second click before they run. Holding Shift while clicking the action skips
 * that second step. Keep the check in one place so every confirmation flow
 * (present and future) behaves the same way.
 */
export const CONFIRM_BYPASS_HINT = 'Shift-click to skip confirmation';

export interface ModifierEventLike {
  shiftKey?: boolean;
}

/** True when the click was made with Shift held, i.e. skip the confirmation step. */
export function shiftBypassesConfirm(event: ModifierEventLike | null | undefined): boolean {
  return event?.shiftKey === true;
}
