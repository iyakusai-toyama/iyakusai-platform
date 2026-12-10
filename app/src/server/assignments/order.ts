import { setDepartmentOrder } from '../../shared/departments.js';
import type { AssignmentsStore } from './store.js';

// The order of departments the whole app uses (2026-12-11, ../../shared/departments.ts), taken from 部署の割り振り so
// that a new year's organisation needs no change of code: a department added, renamed, moved or retired on the screen
// orders every list of the server at once (no restart), and the browser gets the order with the session.

/**
 * Makes the app's order of departments the one of `store`: now, and again after every write kept in it. Without the
 * file, with no department in use, or when it cannot be read: the built-in order. Returns the way to stop following.
 */
export function followDepartmentOrder(store: AssignmentsStore | null): () => void {
  const sync = () => {
    let names: string[] | null;
    try {
      names = store ? store.departmentOrder() : null;
    } catch {
      names = null;
    }
    setDepartmentOrder(names);
  };
  sync();
  return store ? store.onChange(sync) : () => {};
}
