import { useEffect, useRef, type ReactNode } from "react";

export function ProviderAccountSettings({ provider, onClose, children }: {
  provider: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const dismissOutside = (event: Event) => {
      if (details.current?.open && event.target instanceof Node && !details.current.contains(event.target)) {
        details.current.open = false;
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, []);
  return <details ref={details} className="relative shrink-0"
    onToggle={event => { if (!event.currentTarget.open) onClose(); }}
    onKeyDown={event => {
      if (event.key === "Escape" && event.currentTarget.open) {
        event.stopPropagation();
        event.currentTarget.open = false;
        event.currentTarget.querySelector("summary")?.focus();
      }
    }}>
    <summary aria-label={provider + " account settings"} className="cursor-pointer list-none rounded-lg border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800 [&::-webkit-details-marker]:hidden">Settings</summary>
    <div className="absolute right-0 z-20 mt-1 grid max-h-[60vh] w-64 max-w-[80vw] gap-2 overflow-y-auto rounded-xl border border-gray-200 bg-white p-3 shadow-lg dark:border-gray-700 dark:bg-gray-900">
      {children}
    </div>
  </details>;
}
