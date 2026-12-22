export function PageFallback() {
  return (
    <div aria-busy="true" aria-label="Loading" className="space-y-4 pt-2">
      <div className="h-7 w-40 rounded skeleton-bar" />
      <div className="h-4 w-72 max-w-full rounded skeleton-bar" />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4">
        <div className="h-28 rounded-xl skeleton-bar" />
        <div className="h-28 rounded-xl skeleton-bar" />
        <div className="h-28 rounded-xl skeleton-bar" />
      </div>
    </div>
  );
}
