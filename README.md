# Scene Clock Beta for SillyTavern

Independent experimental edition of [Scene Clock](https://github.com/yushikIgarasi/SillyTavern-SceneClock), based on version 0.4.1 (commit `dde3f612278aa4457444bbba413057f8eb3df7f4`). Original MIT license retained.

## What changed

- The default **Checks before replying** mode still asks for one short `<time_check>` before the character's reply. It concerns only the time, the preceding gap and relevant event status. It is not a plan for the reply.
- Time remains background context: earlier events may be ongoing, past or uncertain; the character retains its own personality and conversational initiative. No repeated beginning-of-prompt reminder.
- Each recent timestamp optionally includes its age; the gap before the latest run of user messages and the age of the latest message are calculated locally. Real and manual clocks, per-chat location and old timestamp fallback remain.
- No clock button beside the input field. The floating clock is still optional via the extension's settings, where the latest check can also be inspected. It is off by default.
- Separate settings and per-chat metadata, with read-only migration of the old clock's initial state, zone and historical timestamps. No additional generation requests.
- Automatic update off for the beta.

## Install / rollback

1. Disable the original **Scene Clock** in SillyTavern's **Manage extensions** and reload the page. Do not run both editions together (they use the same optional macro names).
2. Once this repository is published, go to **Extensions → Install extension** and paste its GitHub repository URL. Alternatively, place the extracted extension folder in the applicable third-party extensions directory of your SillyTavern installation.
3. Reload and open **Scene Clock Beta** in the extension settings. Leave **Checks before replying** selected to test chronological continuity. Verify real time and the appropriate time zone (e.g. `Europe/Moscow`).
4. Test in a copy of the chat first. The beta stores its own timestamps and can strip clock tags from generated character messages; the original chat history is not copied or deleted.
5. To roll back, disable or uninstall Beta through **Manage extensions**, reload, then enable the original. The original source and settings are not changed by the Beta.

Optional macros: `{{clock_time}}`, `{{clock_date}}`, `{{clock_weekday}}`, `{{clock_location}}`.

## Русский

Это отдельная экспериментальная версия «Часов сцены». Базовый принцип: время — фон для естественного общения, а не указание персонажу менять тему, контролировать режим или завершать диалог.

- Сохранён режим **«Сверяет перед ответом»**, но проверка теперь фиксирует хронологию, а не план поведения.
- Модель видит реальное время, время суток, метки недавних сообщений, прошедшие часы и дни. Если событие могло завершиться, персонаж учитывает это, не выдавая неизвестные действия собеседника за факт.
- Кнопки с часами рядом с полем ввода больше нет. Часы в настройках остались; плавающие часы можно включить только в настройках, если они понадобятся.
- Настройки Beta отдельные. Исторические метки оригинала читаются без их изменения.
- Для теста сначала отключите оригинальное расширение в **Manage extensions**, перезагрузите страницу, установите Beta и оставьте режим **«Сверяет перед ответом»**. Лучше проверить его в копии переписки.
- Для отката удалите или отключите Beta, перезагрузитесь и включите оригинал. Не запускайте обе версии одновременно.

## Suggested acceptance tests

1. 09:00: character plans a meeting at 12:00. At 19:00 the user writes about something else. Character knows it is evening and the meeting may be past, but answers the actual message.
2. 09:00: user says they're going somewhere. Two minutes later the character must not assume the trip is finished.
3. A pause of 8 h 18 min straddles midnight: the clock should supply the new date and elapsed gap.
4. A late-night conversation should not turn into mandatory scheduling advice. Character-appropriate care may still arise naturally.
5. Disable Beta: no time injection. Enable check mode: the time check is hidden from the normal final message.

Automated local tests: `node --test tests/clock.test.mjs`. These mock the SillyTavern context; end-to-end testing against a live SillyTavern and Gemini installation is still needed.
