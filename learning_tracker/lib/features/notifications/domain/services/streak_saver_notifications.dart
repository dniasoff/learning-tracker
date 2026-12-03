/// Separate 22:00 streak-saver notification with an Android countdown to midnight.
library;

import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:learning_tracker/features/notifications/domain/services/notification_gateway.dart';
import 'package:timezone/timezone.dart' as tz;

bool shouldScheduleStreakSaver({
  required DateTime nowUtc,
  required DateTime fireAtUtc,
  required bool atRisk,
  required bool enabled,
  required bool sacredTime,
  required bool deviceLocked,
}) =>
    enabled &&
    atRisk &&
    fireAtUtc.isAfter(nowUtc) &&
    !sacredTime &&
    !deviceLocked;

const int streakSaverScheduleDays = 7;
const int _streakSaverBaseOffset = 70;

bool shouldScheduleStreakSaverDay({
  required DateTime nowUtc,
  required DateTime fireAtUtc,
  required bool hasActiveStreak,
  required bool learnedToday,
  required int dayOffset,
  required bool enabled,
  required bool sacredTime,
  required bool deviceLocked,
}) =>
    shouldScheduleStreakSaver(
      nowUtc: nowUtc,
      fireAtUtc: fireAtUtc,
      atRisk: hasActiveStreak && !(dayOffset == 0 && learnedToday),
      enabled: enabled,
      sacredTime: sacredTime,
      deviceLocked: deviceLocked,
    );

int streakSaverNotificationId(String profileId, {int dayOffset = 0}) {
  RangeError.checkValueInInterval(dayOffset, 0, streakSaverScheduleDays - 1);
  return notificationBlockBaseForProfile(profileId) +
      _streakSaverBaseOffset +
      dayOffset;
}

class StreakSaverNotifications {
  StreakSaverNotifications({FlutterLocalNotificationsPlugin? plugin})
    : _plugin = plugin ?? FlutterLocalNotificationsPlugin();

  final FlutterLocalNotificationsPlugin _plugin;

  Future<void> schedule({
    required String profileId,
    required DateTime fireAtUtc,
    required DateTime midnightUtc,
    int dayOffset = 0,
    required String title,
    required String body,
  }) async {
    final details = NotificationDetails(
      android: AndroidNotificationDetails(
        'streak_saver',
        'Streak Saver',
        channelDescription:
            'A countdown to midnight when your streak is at risk',
        importance: Importance.high,
        priority: Priority.high,
        when: midnightUtc.millisecondsSinceEpoch,
        showWhen: true,
        usesChronometer: true,
        chronometerCountDown: true,
      ),
    );
    final id = streakSaverNotificationId(profileId, dayOffset: dayOffset);
    final scheduledDate = tz.TZDateTime.from(fireAtUtc.toUtc(), tz.UTC);
    final payload = 'streak_saver:$profileId';
    try {
      await _plugin.zonedSchedule(
        id: id,
        title: title,
        body: body,
        scheduledDate: scheduledDate,
        notificationDetails: details,
        androidScheduleMode: AndroidScheduleMode.exactAllowWhileIdle,
        payload: payload,
      );
    } on PlatformException catch (error) {
      if (error.code != 'exact_alarms_not_permitted') rethrow;
      await _plugin.zonedSchedule(
        id: id,
        title: title,
        body: body,
        scheduledDate: scheduledDate,
        notificationDetails: details,
        androidScheduleMode: AndroidScheduleMode.inexactAllowWhileIdle,
        payload: payload,
      );
    }
  }

  Future<void> cancel(String profileId, {int dayOffset = 0}) =>
      _plugin.cancel(
        id: streakSaverNotificationId(profileId, dayOffset: dayOffset),
      );

  /// Remove the single legacy notification used before the rolling schedule.
  Future<void> cancelLegacy(String profileId) =>
      _plugin.cancel(id: notificationBlockBaseForProfile(profileId) + 24);

  Future<void> cancelAll(String profileId) async {
    await cancelLegacy(profileId);
    for (var dayOffset = 0; dayOffset < streakSaverScheduleDays; dayOffset++) {
      await cancel(profileId, dayOffset: dayOffset);
    }
  }
}
