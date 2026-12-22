// Transient notifications (errors, retries, extension notices).
export interface Toast {
  id: number;
  message: string;
  tone: "info" | "warning" | "error";
}

export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (id: number) => void }) {
  if (toasts.length === 0) return null;
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <div key={toast.id} className={`toast ${toast.tone === "info" ? "" : toast.tone}`} onClick={() => onDismiss(toast.id)}>
          <span style={{ flex: 1 }}>{toast.message}</span>
        </div>
      ))}
    </div>
  );
}
