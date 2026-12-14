import { create } from 'zustand';

function overlay() {
  return create<{ open: boolean; setOpen: (value: boolean) => void }>((set) => ({
    open: false,
    setOpen: (open) => set({ open }),
  }));
}

export const useStudio = overlay();
export const useCommandPalette = overlay();
