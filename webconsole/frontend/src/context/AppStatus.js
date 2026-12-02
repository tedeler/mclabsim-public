import { createContext, useContext } from 'react';

/** State of the GDB server of the simulation (from /api/status): { port, connected, listening, … } | null */
export const GdbContext = createContext(null);
export const useGdb = () => useContext(GdbContext);
