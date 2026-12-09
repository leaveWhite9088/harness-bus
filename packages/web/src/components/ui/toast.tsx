import { create } from 'zustand';

interface ToastState {
  message: string;
  show: (message: string) => void;
}

let timer: ReturnType<typeof setTimeout> | undefined;

const useToast = create<ToastState>((set) => ({
  message: '',
  show: (message) => {
    set({ message });
    clearTimeout(timer);
    timer = setTimeout(() => set({ message: '' }), 4000);
  },
}));

export const toast = (message: string) => useToast.getState().show(message);

export function Toaster() {
  const message = useToast((s) => s.message);
  if (!message) return null;
  return (
    <div role="status" className="fixed bottom-24 left-1/2 z-[80] max-w-[80vw] -translate-x-1/2 rounded-xl bg-ink px-4 py-2 text-center text-[12.5px] wrap-anywhere text-bg shadow-pop">
      {message}
    </div>
  );
}
