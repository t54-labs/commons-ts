import {ArrowLeft, ArrowRight} from "lucide-react";
import type {PagedViewProps} from "./console-view-contracts";

export function FilterTabs<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: Array<{value: T; label: string}>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="filter-tabs" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          type="button"
          className={value === option.value ? "filter-tab filter-tab--active" : "filter-tab"}
          onClick={() => onChange(option.value)}
          aria-pressed={value === option.value}
          key={option.value}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function PageControls({
  page,
  pageNumber,
  canPrevious,
  onPrevious,
  onNext,
}: PagedViewProps) {
  return (
    <nav className="page-controls" aria-label="Result pages">
      <button
        className="page-control"
        type="button"
        onClick={onPrevious}
        disabled={!canPrevious}
        title="Previous page"
        aria-label="Previous page"
      >
        <ArrowLeft size={15} />
      </button>
      <span>Page {pageNumber} · {page.returned_count} shown</span>
      <button
        className="page-control"
        type="button"
        onClick={onNext}
        disabled={!page.has_more || !page.next_cursor}
        title="Next page"
        aria-label="Next page"
      >
        <ArrowRight size={15} />
      </button>
    </nav>
  );
}
