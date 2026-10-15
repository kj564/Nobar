"use client";

export default function Error({ reset }: { error: Error; reset: () => void }) {
  return (
    <div className="min-h-screen bg-ink-950 flex flex-col items-center justify-center text-white">
      <h2 className="text-xl font-bold mb-4">Terjadi kesalahan</h2>
      <button
        onClick={reset}
        className="px-4 py-2 bg-brand-500 rounded-lg hover:bg-brand-600 transition"
      >
        Coba lagi
      </button>
    </div>
  );
}
