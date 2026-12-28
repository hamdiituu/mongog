import { useCallback, useEffect, useRef, useState } from 'react';
import { EMPTY_FILTER, errorMessage } from './document-rows.js';

/** On-demand total count for the applied filter; resets when the namespace or filter changes. */
export function useTotalCount({
  connectionId,
  database,
  collection,
  filter,
}: {
  connectionId: string;
  database: string;
  collection: string;
  filter: string;
}) {
  const [totalCount, setTotalCount] = useState<number | null>(null);
  const [countLoading, setCountLoading] = useState(false);
  const [countError, setCountError] = useState<string | null>(null);
  // A newer request or a reset makes older answers stale.
  const generation = useRef(0);

  const resetCount = useCallback(() => {
    generation.current += 1;
    setTotalCount(null);
    setCountLoading(false);
    setCountError(null);
  }, []);
  useEffect(resetCount, [resetCount, connectionId, database, collection, filter]);

  const calculateTotalCount = async () => {
    const request = ++generation.current;
    setCountLoading(true);
    setCountError(null);
    try {
      const result = await window.mongog.query.collectionCount({
        connectionId,
        database,
        collection,
        filterEjson: filter || EMPTY_FILTER,
      });
      if (request !== generation.current) return;
      setTotalCount(result.count);
    } catch (caught) {
      if (request !== generation.current) return;
      setCountError(errorMessage(caught));
    } finally {
      if (request === generation.current) setCountLoading(false);
    }
  };

  return { resetCount, totalCount, countLoading, countError, calculateTotalCount };
}
