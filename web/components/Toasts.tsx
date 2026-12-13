/** 全局提示条。 */

import { useTreeStore } from '../store/treeStore.ts';

export function Toasts() {
  const toasts = useTreeStore((s) => s.toasts);
  const dismiss = useTreeStore((s) => s.dismissToast);

  if (toasts.length === 0) return null;
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => dismiss(t.id)}>
          {t.message}
        </div>
      ))}
    </div>
  );
}