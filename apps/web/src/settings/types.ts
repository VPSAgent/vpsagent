/** What every settings category gets from the Settings page. */
export interface PaneProps {
  setError: (message: string | null) => void;
  setNotice: (message: string | null) => void;
}
