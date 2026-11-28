export const initialState = () => ({ view: 'list', selected: 0, all: false, follow: null, message: null });

const rowsOf = (snapshot) => [...(snapshot?.tasks ?? []), ...(snapshot?.sessions ?? [])];
const none = (state) => ({ state, effect: null });

const listKey = (state, key, rows) => {
  const row = rows[state.selected];
  switch (key.name) {
    case 'up':
    case 'k':
      return none({ ...state, selected: Math.max(0, state.selected - 1) });
    case 'down':
    case 'j':
      return none({ ...state, selected: Math.min(rows.length - 1, state.selected + 1) });
    case 'return':
      return row ? { state: { ...state, view: 'follow', follow: row }, effect: { type: 'follow', row } } : none(state);
    case 'o':
      return row ? { state, effect: { type: 'open', row, force: Boolean(key.shift) } } : none(state);
    case 'a':
      return { state: { ...state, all: !state.all, selected: 0 }, effect: { type: 'refresh' } };
    case 'r':
      return { state, effect: { type: 'refresh' } };
    case 'q':
      return { state, effect: { type: 'quit' } };
    default:
      return none(state);
  }
};

const followKey = (state, key) => {
  switch (key.name) {
    case 'escape':
    case 'left':
    case 'backspace':
    case 'q':
      return none({ ...state, view: 'list', follow: null });
    case 'o':
      return { state, effect: { type: 'open', row: state.follow, force: Boolean(key.shift) } };
    default:
      return none(state);
  }
};

/**
 * 依按鍵算出下一個畫面狀態與要執行的動作；不碰 I/O，方便測試
 * @returns {{ state: object, effect: null | { type: 'quit' | 'refresh' } | { type: 'follow' | 'open', row: object, force?: boolean } }}
 */
export const reduce = (state, key, snapshot) => {
  if (key.ctrl && key.name === 'c') return { state, effect: { type: 'quit' } };
  const rows = rowsOf(snapshot);
  const current = { ...state, message: null, selected: Math.max(0, Math.min(state.selected, rows.length - 1)) };
  return current.view === 'follow' ? followKey(current, key) : listKey(current, key, rows);
};
