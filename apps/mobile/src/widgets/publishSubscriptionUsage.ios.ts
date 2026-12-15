import { getMessages } from "gt-react-native";
import { requireOptionalNativeModule } from "expo";
import Constants from "expo-constants";
import {
  subscriptionUsageTimeline,
  type SubscriptionUsageSnapshot,
} from "./subscriptionUsageSnapshot";

export async function publishSubscriptionUsage(snapshot: SubscriptionUsageSnapshot) {
  if (Constants.expoConfig?.extra?.nukoIosAdHoc === true) return; // nuko: omit the widget extension.
  const m = await getMessages();
  if (!requireOptionalNativeModule("ExpoWidgets")) return;
  const { default: widget } = await import("./SubscriptionUsage");
  widget.updateTimeline(subscriptionUsageTimeline(snapshot, Date.now(), m));
}
