import "./install.ts?name=admin-orders-page";
import "../../../supabase/functions/admin-orders-page/index.ts";
import { finishCapture } from "./registry.ts";

export const handler = finishCapture("admin-orders-page");
