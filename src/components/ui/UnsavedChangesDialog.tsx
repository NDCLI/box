import { useEffect, useRef } from 'react';
import type { Locale } from '../../i18n/LocaleProvider';

interface Props {
  locale: Locale;
  action: 'close' | 'refresh';
  count: number;
  saving: boolean;
  error: string;
  onChoose: (choice: 'cancel' | 'discard' | 'save') => void;
}

export default function UnsavedChangesDialog({ locale, action, count, saving, error, onChoose }: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const vi = locale === 'vi';
  const verb = action === 'close' ? (vi ? 'đóng' : 'close') : (vi ? 'tải lại' : 'reload');

  useEffect(() => {
    const dialog = dialogRef.current;
    const previous = document.activeElement;
    dialog?.showModal();
    cancelRef.current?.focus();
    return () => {
      dialog?.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby="unsaved-imageview-title"
      aria-describedby="unsaved-imageview-detail"
      className="dt-modal m-auto w-[calc(100%-2rem)] max-w-md rounded-xl p-5 backdrop:bg-black/60"
      onCancel={(event) => {
        event.preventDefault();
        if (!saving) onChoose('cancel');
      }}
      onKeyDown={(event) => {
        // Keep ImageView's global shortcuts from running behind the dialog.
        event.stopPropagation();
      }}
    >
      <h2 id="unsaved-imageview-title" className="text-sm font-semibold text-[var(--text-primary)]">
        {vi ? 'ImageView có thay đổi chưa lưu' : 'Unsaved ImageView changes'}
      </h2>
      <p id="unsaved-imageview-detail" className="mt-2 text-sm text-[var(--text-secondary)]">
        {vi ? `Có ${count} thay đổi chưa lưu. Bạn có muốn lưu lên CVAT trước khi ${verb} không?`
          : `You have ${count} unsaved changes. Save them to CVAT before you ${verb}?`}
      </p>
      {error && <p role="alert" className="mt-2 text-sm text-[var(--status-danger-text)]">{error}</p>}
      <div className="mt-4 flex flex-wrap justify-end gap-2">
        <button ref={cancelRef} type="button" className="dt-btn dt-btn-secondary" disabled={saving} onClick={() => onChoose('cancel')}>
          {vi ? 'Hủy' : 'Cancel'}
        </button>
        <button type="button" className="dt-btn dt-btn-danger" disabled={saving} onClick={() => onChoose('discard')}>
          {vi ? 'Tiếp tục không lưu' : 'Continue without saving'}
        </button>
        <button type="button" className="dt-btn dt-btn-primary" disabled={saving} onClick={() => onChoose('save')}>
          {saving ? (vi ? 'Đang lưu…' : 'Saving…') : (vi ? `Lưu rồi ${verb}` : `Save and ${verb}`)}
        </button>
      </div>
    </dialog>
  );
}
