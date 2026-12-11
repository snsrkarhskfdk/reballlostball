import "./install.ts?name=admin-ops-extra";
import "../../../supabase/functions/admin-ops-extra/index.ts";
import { finishCapture } from "./registry.ts";

export const handler = finishCapture("admin-ops-extra");
