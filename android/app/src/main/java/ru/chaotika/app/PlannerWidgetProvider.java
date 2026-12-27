package ru.chaotika.app;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.Bundle;
import android.view.View;
import android.widget.RemoteViews;
import java.text.ParseException;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.Locale;

public class PlannerWidgetProvider extends AppWidgetProvider {

    private static final int DEFAULT_WIDGET_HEIGHT_DP = 150;
    private static final int NEXT_DAY_REFRESH_REQUEST_CODE = 1008;
    private static final Locale RU_LOCALE = Locale.forLanguageTag("ru-RU");

    @Override
    public void onEnabled(Context context) {
        scheduleNextDayRefresh(context);
        PlannerWidgetSyncScheduler.schedule(context, true);
    }

    @Override
    public void onDisabled(Context context) {
        cancelNextDayRefresh(context);
        PlannerWidgetSyncScheduler.cancelIfUnused(context);
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent == null ? null : intent.getAction();

        if (PlannerWidgetStorage.ACTION_COMPLETE_TASK.equals(action)) {
            handleCompleteTask(context, intent);
            return;
        }

        if (
            PlannerWidgetStorage.ACTION_REFRESH_WIDGET.equals(action) ||
            Intent.ACTION_DATE_CHANGED.equals(action) ||
            Intent.ACTION_TIMEZONE_CHANGED.equals(action)
        ) {
            PlannerWidgetUpdateDispatcher.updateAllWidgets(context);
            PlannerWidgetSyncScheduler.scheduleImmediate(context);
            scheduleNextDayRefresh(context);
            return;
        }

        super.onReceive(context, intent);
        scheduleNextDayRefresh(context);
    }

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        scheduleNextDayRefresh(context);
        PlannerWidgetSyncScheduler.schedule(context, true);

        for (int appWidgetId : appWidgetIds) {
            updateWidget(context, appWidgetManager, appWidgetId);
        }
    }

    @Override
    public void onAppWidgetOptionsChanged(
        Context context,
        AppWidgetManager appWidgetManager,
        int appWidgetId,
        Bundle newOptions
    ) {
        updateWidget(context, appWidgetManager, appWidgetId);
    }

    static void updateAllWidgets(Context context) {
        AppWidgetManager appWidgetManager = AppWidgetManager.getInstance(context);
        ComponentName provider = new ComponentName(context, PlannerWidgetProvider.class);
        int[] appWidgetIds = appWidgetManager.getAppWidgetIds(provider);

        for (int appWidgetId : appWidgetIds) {
            updateWidget(context, appWidgetManager, appWidgetId);
        }
    }

    private static void updateWidget(Context context, AppWidgetManager appWidgetManager, int appWidgetId) {
        RemoteViews views = buildRemoteViews(context, appWidgetManager, appWidgetId);

        appWidgetManager.updateAppWidget(appWidgetId, views);
        appWidgetManager.notifyAppWidgetViewDataChanged(appWidgetId, R.id.planner_widget_task_list);
    }

    private static RemoteViews buildRemoteViews(
        Context context,
        AppWidgetManager appWidgetManager,
        int appWidgetId
    ) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.planner_today_widget);
        WidgetDisplayOptions displayOptions = getDisplayOptions(appWidgetManager, appWidgetId);
        String todayKey = getTodayKey();
        PlannerWidgetState state = PlannerWidgetContract.resolveState(
            PlannerWidgetStorage.readSnapshot(context),
            todayKey
        );
        PlannerWidgetSnapshot snapshot = state.snapshot;
        int backgroundOpacityPercent = PlannerWidgetStorage.readBackgroundOpacityPercent(context);

        views.setInt(
            R.id.planner_widget_root,
            "setBackgroundResource",
            getBackgroundResource(backgroundOpacityPercent)
        );
        views.setOnClickPendingIntent(
            R.id.planner_widget_add_button,
            createAddTaskPendingIntent(context)
        );
        views.setOnClickPendingIntent(
            R.id.planner_widget_refresh_button,
            createManualRefreshPendingIntent(context)
        );
        applyDisplayOptions(views, displayOptions);
        views.setOnClickPendingIntent(R.id.planner_widget_root, createOpenTodayPendingIntent(context));
        views.setTextViewText(
            R.id.planner_widget_date,
            formatDateLabel(snapshot == null ? todayKey : snapshot.dateKey)
        );

        if (state.kind == PlannerWidgetStateKind.NO_SNAPSHOT) {
            bindUnavailableState(context, views, appWidgetId, displayOptions);
            return views;
        }

        bindProgress(views, snapshot);

        if (state.kind == PlannerWidgetStateKind.STALE) {
            views.setTextViewText(
                R.id.planner_widget_title,
                context.getString(R.string.planner_widget_stale_title)
            );
            views.setTextViewText(
                R.id.planner_widget_summary,
                context.getString(R.string.planner_widget_stale_summary)
            );
            bindTaskList(
                context,
                views,
                appWidgetId,
                context.getString(R.string.planner_widget_stale_empty),
                displayOptions
            );
            return views;
        }

        views.setTextViewText(R.id.planner_widget_title, context.getString(R.string.planner_today_widget_title));
        views.setTextViewText(R.id.planner_widget_summary, buildSummaryText(context, snapshot));
        bindTaskList(
            context,
            views,
            appWidgetId,
            context.getString(R.string.planner_widget_empty_today),
            displayOptions
        );

        return views;
    }

    private static void bindUnavailableState(
        Context context,
        RemoteViews views,
        int appWidgetId,
        WidgetDisplayOptions displayOptions
    ) {
        views.setTextViewText(R.id.planner_widget_title, context.getString(R.string.planner_today_widget_title));
        views.setTextViewText(R.id.planner_widget_summary, context.getString(R.string.planner_widget_no_snapshot_summary));
        views.setProgressBar(R.id.planner_widget_progress, 100, 0, false);
        bindTaskList(
            context,
            views,
            appWidgetId,
            context.getString(R.string.planner_widget_no_snapshot_empty),
            displayOptions
        );
    }

    private static void bindProgress(RemoteViews views, PlannerWidgetSnapshot snapshot) {
        int totalToday = snapshot.todayCount + snapshot.doneTodayCount;
        int progress = totalToday == 0 ? 0 : Math.round((snapshot.doneTodayCount * 100f) / totalToday);

        views.setProgressBar(R.id.planner_widget_progress, 100, progress, false);
    }

    private static void bindTaskList(
        Context context,
        RemoteViews views,
        int appWidgetId,
        String emptyText,
        WidgetDisplayOptions displayOptions
    ) {
        views.setRemoteAdapter(
            R.id.planner_widget_task_list,
            PlannerWidgetTaskRemoteViewsService.createTodayIntent(
                context,
                appWidgetId,
                displayOptions.taskTextSizeSp
            )
        );
        views.setPendingIntentTemplate(
            R.id.planner_widget_task_list,
            createCompleteTaskPendingIntentTemplate(context)
        );
        views.setEmptyView(R.id.planner_widget_task_list, R.id.planner_widget_empty);
        views.setTextViewText(R.id.planner_widget_empty, emptyText);
    }

    private static String buildSummaryText(Context context, PlannerWidgetSnapshot snapshot) {
        int totalToday = snapshot.todayCount + snapshot.doneTodayCount;
        String summary = totalToday == 0
            ? context.getString(R.string.planner_widget_no_today_tasks)
            : context.getString(R.string.planner_widget_done_summary, snapshot.doneTodayCount, totalToday);

        if (snapshot.overdueCount > 0) {
            summary += " - " + context.getResources().getQuantityString(
                R.plurals.planner_widget_overdue_summary,
                snapshot.overdueCount,
                snapshot.overdueCount
            );
        }

        return summary;
    }

    private static void handleCompleteTask(Context context, Intent intent) {
        String taskId = intent.getStringExtra(PlannerWidgetStorage.EXTRA_WIDGET_TASK_ID);
        PlannerWidgetConfiguration configuration = PlannerWidgetStorage.readConfiguration(context);

        if (
            !configuration.readOnly &&
            PlannerWidgetContract.canCompleteTask(PlannerWidgetStorage.readSnapshot(context), taskId) &&
            PlannerWidgetStorage.storePendingCompletedTaskId(context, taskId,
                intent.getIntExtra(PlannerWidgetStorage.EXTRA_WIDGET_TASK_VERSION, 0))
        ) {
            PlannerWidgetStorage.markTaskCompletedInSnapshot(context, taskId);
        }

        PlannerWidgetUpdateDispatcher.updateAllWidgets(context);
        PlannerWidgetSyncScheduler.scheduleImmediate(context);
    }

    static PendingIntent createCompleteTaskPendingIntentTemplate(Context context) {
        Intent intent = new Intent(context, PlannerWidgetProvider.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_MUTABLE;

        intent.setAction(PlannerWidgetStorage.ACTION_COMPLETE_TASK);

        return PendingIntent.getBroadcast(context, 1009, intent, flags);
    }

    static PendingIntent createOpenTodayPendingIntent(Context context) {
        return createOpenRoutePendingIntent(
            context,
            PlannerWidgetStorage.TODAY_ROUTE,
            1007,
            PlannerWidgetStorage.ACTION_OPEN_TODAY
        );
    }

    static PendingIntent createAddTaskPendingIntent(Context context) {
        return createOpenRoutePendingIntent(
            context,
            PlannerWidgetStorage.ADD_TASK_ROUTE,
            1010,
            PlannerWidgetStorage.ACTION_ADD_TASK
        );
    }

    static PendingIntent createManualRefreshPendingIntent(Context context) {
        Intent intent = new Intent(context, PlannerWidgetProvider.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        intent.setAction(PlannerWidgetStorage.ACTION_REFRESH_WIDGET);

        return PendingIntent.getBroadcast(context, 1011, intent, flags);
    }

    private static PendingIntent createOpenRoutePendingIntent(
        Context context,
        String route,
        int requestCode,
        String action
    ) {
        Intent intent = new Intent(context, MainActivity.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        intent.setAction(action);
        intent.putExtra(PlannerWidgetStorage.EXTRA_WIDGET_ROUTE, route);
        intent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);

        return PendingIntent.getActivity(context, requestCode, intent, flags);
    }

    private static PendingIntent createRefreshPendingIntent(Context context) {
        Intent intent = new Intent(context, PlannerWidgetProvider.class);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        intent.setAction(PlannerWidgetStorage.ACTION_REFRESH_WIDGET);

        return PendingIntent.getBroadcast(context, NEXT_DAY_REFRESH_REQUEST_CODE, intent, flags);
    }

    private static void scheduleNextDayRefresh(Context context) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);

        if (alarmManager == null) {
            return;
        }

        alarmManager.set(
            AlarmManager.RTC_WAKEUP,
            getNextDayRefreshAtMillis(),
            createRefreshPendingIntent(context)
        );
    }

    private static void cancelNextDayRefresh(Context context) {
        AlarmManager alarmManager = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);

        if (alarmManager == null) {
            return;
        }

        alarmManager.cancel(createRefreshPendingIntent(context));
    }

    private static long getNextDayRefreshAtMillis() {
        Calendar calendar = Calendar.getInstance();

        calendar.add(Calendar.DAY_OF_YEAR, 1);
        calendar.set(Calendar.HOUR_OF_DAY, 0);
        calendar.set(Calendar.MINUTE, 1);
        calendar.set(Calendar.SECOND, 0);
        calendar.set(Calendar.MILLISECOND, 0);

        return calendar.getTimeInMillis();
    }

    private static WidgetDisplayOptions getDisplayOptions(
        AppWidgetManager appWidgetManager,
        int appWidgetId
    ) {
        Bundle options = appWidgetManager.getAppWidgetOptions(appWidgetId);
        int minHeight = options == null
            ? DEFAULT_WIDGET_HEIGHT_DP
            : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, DEFAULT_WIDGET_HEIGHT_DP);
        int maxHeight = options == null
            ? minHeight
            : options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, minHeight);
        int effectiveHeight = Math.max(minHeight, maxHeight);
        boolean showDate = effectiveHeight >= 130;
        boolean showProgress = effectiveHeight >= 125;
        float taskTextSizeSp = effectiveHeight >= 260 ? 18f : 17f;

        return new WidgetDisplayOptions(taskTextSizeSp, showDate, showProgress);
    }

    private static void applyDisplayOptions(RemoteViews views, WidgetDisplayOptions displayOptions) {
        views.setViewVisibility(R.id.planner_widget_date, displayOptions.showDate ? View.VISIBLE : View.GONE);
        views.setViewVisibility(R.id.planner_widget_progress, displayOptions.showProgress ? View.VISIBLE : View.GONE);
    }

    private static int getBackgroundResource(int opacityPercent) {
        if (opacityPercent <= 47) {
            return R.drawable.planner_widget_background_40;
        }

        if (opacityPercent <= 62) {
            return R.drawable.planner_widget_background_55;
        }

        if (opacityPercent <= 77) {
            return R.drawable.planner_widget_background_70;
        }

        if (opacityPercent <= 92) {
            return R.drawable.planner_widget_background_85;
        }

        return R.drawable.planner_widget_background;
    }

    private static String getTodayKey() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
    }

    private static String formatDateLabel(String dateKey) {
        try {
            Date date = new SimpleDateFormat("yyyy-MM-dd", Locale.US).parse(dateKey);

            if (date == null) {
                return dateKey;
            }

            return new SimpleDateFormat("d MMMM, EEEE", RU_LOCALE).format(date);
        } catch (ParseException exception) {
            return dateKey;
        }
    }

    private static final class WidgetDisplayOptions {
        final boolean showDate;
        final boolean showProgress;
        final float taskTextSizeSp;

        WidgetDisplayOptions(float taskTextSizeSp, boolean showDate, boolean showProgress) {
            this.taskTextSizeSp = taskTextSizeSp;
            this.showDate = showDate;
            this.showProgress = showProgress;
        }
    }
}
