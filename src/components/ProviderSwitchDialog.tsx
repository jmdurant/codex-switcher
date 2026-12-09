import { useEffect, useRef } from "react";

export function ProviderSwitchDialog({ provider, account, confirm, cancel }: {
  provider: string; account?: string; confirm: () => void; cancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} onCancel={cancel} aria-label={`Switch ${provider} account`}
    className="m-auto max-w-md rounded-2xl border border-gray-200 bg-white p-5 shadow-xl backdrop:bg-black/40 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100">
    <h2 className="font-semibold">Switch {provider}{account ? ` to ${account}` : " account"}?</h2>
    <p className="my-4 text-sm">The switcher will capture your linked conversations, close their CLI processes, switch accounts, and request a resume. Every running session must be linked before it can proceed.</p>
    <div className="flex justify-end gap-3">
      <button autoFocus onClick={cancel} className="rounded-lg border px-3 py-2 text-sm">Cancel</button>
      <button onClick={confirm} className="rounded-lg bg-red-600 px-3 py-2 text-sm text-white">Close &amp; Switch</button>
    </div>
  </dialog>;
}
