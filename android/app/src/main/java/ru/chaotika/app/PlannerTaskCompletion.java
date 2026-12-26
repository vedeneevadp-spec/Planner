package ru.chaotika.app;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

final class PlannerTaskCompletion {
    enum Decision { COMPLETE, ALREADY_DONE, INACTIVE, CONFLICT }

    private PlannerTaskCompletion() {}

    /** Capture the tap once, before a job, reboot or an offline retry can cross midnight. */
    static JSONObject capture(long timestamp, String plannerZone) {
        SimpleDateFormat utc = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        utc.setTimeZone(TimeZone.getTimeZone("UTC"));
        String zone = plannerZone == null || plannerZone.isEmpty() ? TimeZone.getDefault().getID() : plannerZone;
        try {
            return new JSONObject()
                .put("mutationId", PlannerUuidV7.generate())
                .put("completion", new JSONObject()
                    .put("instantUtc", utc.format(new Date(timestamp)))
                    .put("timeZone", zone));
        } catch (JSONException exception) { throw new IllegalStateException(exception); }
    }

    static boolean hasUncheckedItems(JSONObject task) {
        JSONArray groups = task.optJSONArray("checklist");
        if (groups == null) return false;
        for (int i = 0; i < groups.length(); i++) {
            JSONObject group = groups.optJSONObject(i);
            JSONArray items = group == null ? null : group.optJSONArray("items");
            if (items == null) return true;
            for (int j = 0; j < items.length(); j++) {
                JSONObject item = items.optJSONObject(j);
                if (item == null || !item.optBoolean("checked", false)) return true;
            }
        }
        return false;
    }

    static Decision decide(JSONObject task, int expectedVersion) {
        String status = task.optString("status", "");
        if ("done".equals(status)) return Decision.ALREADY_DONE;
        if (!"todo".equals(status) && !"in_progress".equals(status)) return Decision.INACTIVE;
        int version = task.optInt("version", 0);
        if (version <= 0 || (expectedVersion > 0 && expectedVersion != version)) return Decision.CONFLICT;
        if (hasUncheckedItems(task)) return Decision.CONFLICT;
        return Decision.COMPLETE;
    }
}
