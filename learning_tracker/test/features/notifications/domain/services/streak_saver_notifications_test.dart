import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:learning_tracker/features/notifications/domain/services/notification_gateway.dart';
import 'package:learning_tracker/features/notifications/domain/services/streak_saver_notifications.dart';
import 'package:mocktail/mocktail.dart';
import 'package:timezone/data/latest_all.dart' as tz_data;
import 'package:timezone/timezone.dart' as tz;

class _Plugin extends Mock implements FlutterLocalNotificationsPlugin {}

void main() {
  setUpAll(() {
    tz_data.initializeTimeZones();
    registerFallbackValue(const NotificationDetails());
    registerFallbackValue(tz.TZDateTime(tz.UTC, 2026));
    registerFallbackValue(AndroidScheduleMode.exactAllowWhileIdle);
  });

  test('schedule decision respects learning, toggle, lock and cutoff', () {
    final now = DateTime.utc(2026, 3, 25, 20);
    final fireAt = DateTime.utc(2026, 3, 26, 2);
    bool check({
      bool atRisk = true,
      bool enabled = true,
      bool sacred = false,
      bool locked = false,
      DateTime? fire,
    }) => shouldScheduleStreakSaver(
      nowUtc: now,
      fireAtUtc: fire ?? fireAt,
      atRisk: atRisk,
      enabled: enabled,
      sacredTime: sacred,
      deviceLocked: locked,
    );
    expect(check(), isTrue);
    expect(check(atRisk: false), isFalse);
    expect(check(enabled: false), isFalse);
    expect(check(sacred: true), isFalse);
    expect(check(locked: true), isFalse);
    expect(check(fire: now), isFalse);
  });

  test('learning today cancels only today and future days remain eligible', () {
    final now = DateTime.utc(2026, 3, 25, 20);
    bool check(
      int dayOffset, {
      bool learnedToday = false,
      bool sacred = false,
      bool locked = false,
    }) => shouldScheduleStreakSaverDay(
      nowUtc: now,
      fireAtUtc: now.add(Duration(days: dayOffset, hours: 2)),
      hasActiveStreak: true,
      learnedToday: learnedToday,
      dayOffset: dayOffset,
      enabled: true,
      sacredTime: sacred,
      deviceLocked: locked,
    );
    expect(check(0, learnedToday: true), isFalse);
    expect(check(1, learnedToday: true), isTrue);
    expect(check(2, sacred: true), isFalse);
    expect(check(3, locked: true), isFalse);
  });

  test('streak saver ids use seven distinct reserved slots per profile', () {
    const profile = '01JQ8M9Y7V3K2N6P4R5T8W0X1Z';
    final ids = List.generate(
      streakSaverScheduleDays,
      (offset) => streakSaverNotificationId(profile, dayOffset: offset),
    );
    expect(ids.toSet(), hasLength(streakSaverScheduleDays));
    expect(
      ids,
      everyElement(
        inInclusiveRange(
          notificationBlockBaseForProfile(profile) + 70,
          notificationBlockBaseForProfile(profile) + 76,
        ),
      ),
    );
  });

  test('schedules separate per-profile countdown and can cancel it', () async {
    final plugin = _Plugin();
    when(
      () => plugin.zonedSchedule(
        id: any(named: 'id'),
        scheduledDate: any(named: 'scheduledDate'),
        notificationDetails: any(named: 'notificationDetails'),
        androidScheduleMode: any(named: 'androidScheduleMode'),
        title: any(named: 'title'),
        body: any(named: 'body'),
        payload: any(named: 'payload'),
        matchDateTimeComponents: any(named: 'matchDateTimeComponents'),
      ),
    ).thenAnswer((_) async {});
    when(() => plugin.cancel(id: any(named: 'id'))).thenAnswer((_) async {});
    final service = StreakSaverNotifications(plugin: plugin);
    const profile = '01JQ8M9Y7V3K2N6P4R5T8W0X1Z';
    final fireAt = DateTime.utc(2026, 3, 26, 2);
    final midnight = DateTime.utc(2026, 3, 26, 4);
    await service.schedule(
      profileId: profile,
      dayOffset: 6,
      fireAtUtc: fireAt,
      midnightUtc: midnight,
      title: 'Streak Saver',
      body: 'Keep your streak',
    );
    final details =
        verify(
              () => plugin.zonedSchedule(
                id: streakSaverNotificationId(profile, dayOffset: 6),
                scheduledDate: any(named: 'scheduledDate'),
                notificationDetails: captureAny(named: 'notificationDetails'),
                androidScheduleMode: any(named: 'androidScheduleMode'),
                title: any(named: 'title'),
                body: any(named: 'body'),
                payload: 'streak_saver:$profile',
                matchDateTimeComponents: any(named: 'matchDateTimeComponents'),
              ),
            ).captured.single
            as NotificationDetails;
    expect(
      streakSaverNotificationId(profile),
      isNot(streakAlertIdForProfile(profile)),
    );
    expect(details.android!.channelId, 'streak_saver');
    expect(details.android!.importance, Importance.high);
    expect(details.android!.showWhen, isTrue);
    expect(details.android!.usesChronometer, isTrue);
    expect(details.android!.chronometerCountDown, isTrue);
    expect(details.android!.when, midnight.millisecondsSinceEpoch);
    await service.cancel(profile, dayOffset: 6);
    verify(
      () => plugin.cancel(id: streakSaverNotificationId(profile, dayOffset: 6)),
    ).called(1);
  });

  test(
    'falls back to inexact scheduling when exact alarms are denied',
    () async {
      final plugin = _Plugin();
      when(
        () => plugin.zonedSchedule(
          id: any(named: 'id'),
          scheduledDate: any(named: 'scheduledDate'),
          notificationDetails: any(named: 'notificationDetails'),
          androidScheduleMode: any(named: 'androidScheduleMode'),
          title: any(named: 'title'),
          body: any(named: 'body'),
          payload: any(named: 'payload'),
          matchDateTimeComponents: any(named: 'matchDateTimeComponents'),
        ),
      ).thenAnswer((invocation) async {
        final mode =
            invocation.namedArguments[#androidScheduleMode]
                as AndroidScheduleMode;
        if (mode == AndroidScheduleMode.exactAllowWhileIdle) {
          throw PlatformException(code: 'exact_alarms_not_permitted');
        }
      });
      final service = StreakSaverNotifications(plugin: plugin);
      await service.schedule(
        profileId: 'profile',
        dayOffset: 2,
        fireAtUtc: DateTime.utc(2026, 3, 26, 22),
        midnightUtc: DateTime.utc(2026, 3, 27),
        title: 'Streak Saver',
        body: 'Keep your streak',
      );
      verifyInOrder([
        () => plugin.zonedSchedule(
          id: streakSaverNotificationId('profile', dayOffset: 2),
          scheduledDate: any(named: 'scheduledDate'),
          notificationDetails: any(named: 'notificationDetails'),
          androidScheduleMode: AndroidScheduleMode.exactAllowWhileIdle,
          title: any(named: 'title'),
          body: any(named: 'body'),
          payload: 'streak_saver:profile',
          matchDateTimeComponents: any(named: 'matchDateTimeComponents'),
        ),
        () => plugin.zonedSchedule(
          id: streakSaverNotificationId('profile', dayOffset: 2),
          scheduledDate: any(named: 'scheduledDate'),
          notificationDetails: any(named: 'notificationDetails'),
          androidScheduleMode: AndroidScheduleMode.inexactAllowWhileIdle,
          title: any(named: 'title'),
          body: any(named: 'body'),
          payload: 'streak_saver:profile',
          matchDateTimeComponents: any(named: 'matchDateTimeComponents'),
        ),
      ]);
    },
  );
}
