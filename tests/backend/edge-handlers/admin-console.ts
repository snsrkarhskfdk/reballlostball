import "./install.ts?name=admin-console";
import "../../../supabase/functions/admin-console/index.ts";
import { finishCapture } from "./registry.ts";

export const handler = finishCapture("admin-console");
