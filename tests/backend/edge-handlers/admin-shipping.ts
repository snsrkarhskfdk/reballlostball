import "./install.ts?name=admin-shipping";
import "../../../supabase/functions/admin-shipping/index.ts";
import { finishCapture } from "./registry.ts";

export const handler = finishCapture("admin-shipping");
