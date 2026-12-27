export function createConfirmation() {
  let pending = false;
  return {
    cancel(close: () => void) {
      if (!pending) close();
    },
    async submit(clickCount: number, confirm: () => void | Promise<void>) {
      if (pending || clickCount > 1) return;
      pending = true;
      try {
        await confirm();
      } finally {
        pending = false;
      }
    },
  };
}
