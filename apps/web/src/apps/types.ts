/** What every part of an app's page gets from the Apps page. */
export interface SectionProps {
  onRefresh: () => Promise<void>;
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}
