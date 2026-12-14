import { Component, lazy, Suspense, type ReactNode } from "react";
import { Dialog, DialogContent, DialogTrigger, DialogTitle } from "@/components/ui/dialog";

const DailyRegister = lazy(() => import("./DailyRegister"));

class ReportBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? (
      <p className="p-6">گزارش باز نشد. صفحه را ببندید و دوباره تلاش کنید.</p>
    ) : (
      this.props.children
    );
  }
}

export function RegisterButton() {
  return (
    <Dialog>
      <DialogTrigger
        aria-label="صندوق و گزارش روزانه"
        title="صندوق و گزارش روزانه"
        className="flex h-11 min-w-11 shrink-0 flex-col items-center justify-center rounded-xl bg-gradient-to-br from-teal-500 to-emerald-800 text-[10px] font-bold leading-3 text-white shadow-md active:scale-95"
      >
        <svg
          viewBox="0 0 32 28"
          className="h-6 w-7"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 11h20l4 10v5H2v-5zM2 21h28M13 24h6M9 11V2l3 2 3-2 3 2 3-2v9" />
          <path stroke="#fde68a" d="M12 7h6M8 15h3m2 0h3m2 0h6M7 18h3m3 0h3m2 0h7" />
        </svg>
        صندوق
      </DialogTrigger>
      <DialogContent
        dir="rtl"
        aria-describedby={undefined}
        className="flex h-[100dvh] max-w-2xl flex-col gap-0 overflow-hidden border-0 p-0 sm:h-[92dvh] sm:rounded-3xl [&>button]:top-[calc(1rem+env(safe-area-inset-top))]"
      >
        <DialogTitle className="border-b pb-4 pt-[calc(1rem+env(safe-area-inset-top))] text-center text-base">
          صندوق روزانه
        </DialogTitle>
        <ReportBoundary>
          <Suspense fallback={<p className="p-6">در حال آماده‌سازی گزارش…</p>}>
            <DailyRegister />
          </Suspense>
        </ReportBoundary>
      </DialogContent>
    </Dialog>
  );
}
