/**
 * When the host console shows its split view: the playlist and the run of show
 * in their own half, apart from the controls. The console reads this to decide
 * where those two panels are drawn, and app/globals.css lays them out, so each
 * rule here is written there word for word (splitView.test.ts checks).
 */

/** Two columns: an unfolded phone held sideways, or a tablet. */
export const SPLIT_COLUMNS_QUERY = "(max-width: 1080px) and (min-width: 700px) and (min-height: 480px)";

/**
 * The iPhone Duo open and held upright: controls above the fold, lists below.
 * The fold is half way along a 951px screen, so the rule stops at 960 high:
 * anything taller is a tablet, which keeps its two columns.
 */
export const SPLIT_STACK_QUERY =
  "(min-width: 640px) and (max-width: 799px) and (min-height: 760px) and (max-height: 960px)";

/** The iPhone Duo open and held sideways: the two columns, meeting on the fold. CSS only. */
export const FOLD_WIDE_QUERY =
  "(min-width: 860px) and (max-width: 960px) and (min-height: 480px) and (max-height: 700px)";

/** Either way of splitting. */
export const SPLIT_VIEW_QUERY = `${SPLIT_COLUMNS_QUERY}, ${SPLIT_STACK_QUERY}`;
