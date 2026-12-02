import { createContext, useContext } from "react";

export const InsideWorkedContext = createContext(false);

export function useInsideWorked(): boolean {
  return useContext(InsideWorkedContext);
}
