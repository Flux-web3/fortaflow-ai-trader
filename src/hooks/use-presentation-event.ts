import { useEffect } from "react";
import {
  productMeasurementService,
  type PresentationEvent,
} from "@/lib/services/productMeasurementService";

/** Report once per record shown; `subjectId` stays undefined until it is on the screen. */
export function usePresentationEvent(event: PresentationEvent, subjectId: string | undefined) {
  useEffect(() => {
    if (subjectId) void productMeasurementService.present(event, subjectId);
  }, [event, subjectId]);
}
