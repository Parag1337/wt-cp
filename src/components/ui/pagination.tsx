"use client";

import { CaretLeft, CaretRight } from "@phosphor-icons/react";

/**
 * Compact page navigation for server-paginated lists.
 * Renders nothing when there is only one page.
 */
export function Pagination({
  page,
  totalPages,
  onPageChange,
  label = "Pagination",
}: {
  page: number;
  totalPages: number;
  onPageChange: (page: number) => void;
  label?: string;
}) {
  if (totalPages <= 1) return null;

  // Small window of page numbers around the current page (max 5 slots).
  const windowSize = 5;
  let start = Math.max(1, page - Math.floor(windowSize / 2));
  const end = Math.min(totalPages, start + windowSize - 1);
  start = Math.max(1, end - windowSize + 1);

  const pages: number[] = [];
  for (let n = start; n <= end; n += 1) pages.push(n);

  const buttonClass =
    "inline-flex min-w-10 items-center justify-center rounded-full px-3 py-2 text-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-forest-600";

  return (
    <nav aria-label={label} className="mt-10 flex items-center justify-center gap-1.5">
      <button
        type="button"
        onClick={() => onPageChange(page - 1)}
        disabled={page <= 1}
        aria-label="Previous page"
        className={`${buttonClass} border border-forest-800/15 text-forest-700 hover:border-forest-800/40 hover:bg-forest-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-forest-800/15 disabled:hover:bg-transparent`}
      >
        <CaretLeft size={16} weight="bold" aria-hidden="true" />
      </button>

      {start > 1 && (
        <>
          <button
            type="button"
            onClick={() => onPageChange(1)}
            className={`${buttonClass} text-forest-700 hover:bg-forest-800/5`}
            aria-label="Page 1"
          >
            1
          </button>
          {start > 2 && (
            <span className="px-1 text-sm text-forest-500" aria-hidden="true">
              …
            </span>
          )}
        </>
      )}

      {pages.map((n) => (
        <button
          key={n}
          type="button"
          onClick={() => onPageChange(n)}
          aria-current={n === page ? "page" : undefined}
          aria-label={`Page ${n}`}
          className={`${buttonClass} ${
            n === page
              ? "bg-forest-800 font-semibold text-white"
              : "text-forest-700 hover:bg-forest-800/5"
          }`}
        >
          {n}
        </button>
      ))}

      {end < totalPages && (
        <>
          {end < totalPages - 1 && (
            <span className="px-1 text-sm text-forest-500" aria-hidden="true">
              …
            </span>
          )}
          <button
            type="button"
            onClick={() => onPageChange(totalPages)}
            className={`${buttonClass} text-forest-700 hover:bg-forest-800/5`}
            aria-label={`Page ${totalPages}`}
          >
            {totalPages}
          </button>
        </>
      )}

      <button
        type="button"
        onClick={() => onPageChange(page + 1)}
        disabled={page >= totalPages}
        aria-label="Next page"
        className={`${buttonClass} border border-forest-800/15 text-forest-700 hover:border-forest-800/40 hover:bg-forest-50 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:border-forest-800/15 disabled:hover:bg-transparent`}
      >
        <CaretRight size={16} weight="bold" aria-hidden="true" />
      </button>
    </nav>
  );
}
