import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:soduwork_mobile/screens/conversation_search.dart';
import 'package:soduwork_mobile/screens/legal_review_screen.dart';
import 'package:soduwork_mobile/screens/profile_screen.dart';
import 'package:soduwork_mobile/ui/mobile_display_preferences.dart';

import 'account_surface_polish_test.dart' as fixture;

const _searchError = 'Conversation sync failed. Retry to read current results.';
const _legalTitle = 'Review the updated user agreement';
const _signOutText =
    'This device will be signed out. Synced conversations remain in your workspace.';

Future<void> _show(
  WidgetTester tester,
  fixture.AccountSurfaceState state,
  Widget page, {
  double height = 568,
  double keyboard = 0,
}) async {
  tester.view.physicalSize = Size(320, height);
  tester.view.devicePixelRatio = 1;
  tester.view.viewInsets = FakeViewPadding(bottom: keyboard);
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  addTearDown(tester.view.resetViewInsets);
  addTearDown(state.dispose);
  final preferences = MobileDisplayPreferences(persist: false)
    ..language = MobileLanguage.english;
  addTearDown(preferences.dispose);
  await tester.pumpWidget(
    fixture.accountSurfaceHarness(
      state: state,
      page: page,
      scale: 2,
      preferences: preferences,
    ),
  );
  await tester.pumpAndSettle();
}

Future<void> _query(WidgetTester tester, String value) async {
  await tester.enterText(
    find.byKey(const Key('conversation-search-input')),
    value,
  );
  await tester.pumpAndSettle();
}

Future<void> _revealSearch(WidgetTester tester, Finder target) async {
  final scrollable = find
      .descendant(
        of: find.byType(CustomScrollView),
        matching: find.byType(Scrollable),
      )
      .first;
  await tester.scrollUntilVisible(
    target,
    160,
    scrollable: scrollable,
    maxScrolls: 30,
  );
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'failed unmatched search shows its error instead of a successful empty state',
    (tester) async {
      final unexpected = <String>[];
      final state = fixture.AccountSurfaceState(
        fixture.AccountSurfaceApi(unexpected),
        unexpected,
      );
      state.accountConversations.error = _searchError;
      await _show(tester, state, const ConversationSearch(), keyboard: 180);
      await _query(tester, 'unmatched-query');
      expect(find.text('No results'), findsNothing);
      expect(find.text('New conversation'), findsNothing);
      expect(find.text(_searchError), findsOneWidget);
      final viewport = tester.getRect(find.byType(CustomScrollView));
      final message = tester.widget<SelectableText>(
        find.byType(SelectableText),
      );
      final firstLineHeight =
          message.style!.fontSize! * 2 * message.style!.height!;
      final errorTop = tester.getTopLeft(find.text(_searchError)).dy;
      expect(errorTop, greaterThanOrEqualTo(viewport.top));
      expect(errorTop + firstLineHeight, lessThanOrEqualTo(viewport.bottom));
      await _revealSearch(tester, find.text('Retry'));
      expect(
        find.byKey(const Key('conversation-search-input')).hitTestable(),
        findsOneWidget,
      );
      expect(state.searchRefreshes, 0);
      await tester.tap(find.text('Retry'));
      await tester.pumpAndSettle();
      expect(state.searchRefreshes, 1);
      expect(state.tasks.single.title, fixture.accountLongTitle);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'long unmatched search error remains complete and retryable on a short viewport',
    (tester) async {
      final unexpected = <String>[];
      final state = fixture.AccountSurfaceState(
        fixture.AccountSurfaceApi(unexpected),
        unexpected,
      );
      state.accountConversations.error = fixture.accountLongError;
      await _show(
        tester,
        state,
        const ConversationSearch(),
        height: 480,
        keyboard: 160,
      );
      await _query(tester, 'unmatched-query');
      expect(find.text('No results'), findsNothing);
      expect(
        tester.widget<SelectableText>(find.byType(SelectableText)).data,
        fixture.accountLongError,
      );
      await _revealSearch(tester, find.text('Retry'));
      expect(find.text('Retry').hitTestable(), findsOneWidget);
      expect(
        find.byKey(const Key('conversation-search-input')).hitTestable(),
        findsOneWidget,
      );
      expect(state.searchRefreshes, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'successful unmatched search retains the existing new-conversation empty state',
    (tester) async {
      final unexpected = <String>[];
      final state = fixture.AccountSurfaceState(
        fixture.AccountSurfaceApi(unexpected),
        unexpected,
      );
      await _show(tester, state, const ConversationSearch(), keyboard: 180);
      await _query(tester, 'unmatched-query');
      expect(find.text('No results'), findsOneWidget);
      await _revealSearch(tester, find.text('New conversation'));
      expect(find.text('New conversation').hitTestable(), findsOneWidget);
      expect(state.searchRefreshes, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'sync failure retains matching cached results and disables retry while loading',
    (tester) async {
      final unexpected = <String>[];
      final state = fixture.AccountSurfaceState(
        fixture.AccountSurfaceApi(unexpected),
        unexpected,
      );
      state.accountConversations.error = _searchError;
      state.accountConversations.loading = true;
      await _show(tester, state, const ConversationSearch(), keyboard: 180);
      await _query(tester, '项目');
      expect(find.text(fixture.accountLongTitle), findsOneWidget);
      expect(find.text('No results'), findsNothing);
      await _revealSearch(tester, find.text('Retry'));
      expect(
        tester
            .widget<TextButton>(find.widgetWithText(TextButton, 'Retry'))
            .onPressed,
        isNull,
      );
      expect(state.searchRefreshes, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'legal long title is readable without changing consent or requesting acceptance',
    (tester) async {
      final unexpected = <String>[];
      final api = fixture.AccountSurfaceApi(unexpected);
      final state = fixture.AccountSurfaceState(api, unexpected);
      await _show(tester, state, const LegalReviewScreen(), height: 480);
      await tester.longPress(find.byTooltip(_legalTitle));
      await tester.pumpAndSettle();
      expect(find.text(_legalTitle), findsNWidgets(2));
      expect(
        tester.widget<CheckboxListTile>(find.byType(CheckboxListTile)).value,
        isFalse,
      );
      expect(api.legalReads, 1);
      expect(api.accepts, 0);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'short-screen sign-out dialog preserves the complete explanation and cancellation',
    (tester) async {
      final unexpected = <String>[];
      final state = fixture.AccountSurfaceState(
        fixture.AccountSurfaceApi(unexpected),
        unexpected,
      );
      await _show(tester, state, const ProfileScreen(), height: 480);
      final exit = find.widgetWithText(OutlinedButton, 'Sign out');
      await tester.ensureVisible(exit);
      await tester.pumpAndSettle();
      await tester.tap(exit);
      await tester.pumpAndSettle();
      final dialog = find.byType(AlertDialog);
      expect(tester.widget<AlertDialog>(dialog).scrollable, isTrue);
      final paragraph = tester.renderObject<RenderParagraph>(
        find.text(_signOutText),
      );
      expect(
        paragraph.size.height,
        greaterThanOrEqualTo(
          paragraph.getMaxIntrinsicHeight(paragraph.size.width),
        ),
      );
      final scrollable = find.descendant(
        of: dialog,
        matching: find.byType(Scrollable),
      );
      final scroll = tester.state<ScrollableState>(scrollable);
      scroll.position.jumpTo(scroll.position.maxScrollExtent);
      await tester.pumpAndSettle();
      final endBox = paragraph
          .getBoxesForSelection(
            TextSelection(
              baseOffset: _signOutText.length - 1,
              extentOffset: _signOutText.length,
            ),
          )
          .last;
      final textEnd = paragraph.localToGlobal(
        Offset(endBox.right, endBox.bottom),
      );
      expect(
        textEnd.dy,
        lessThanOrEqualTo(tester.getBottomRight(scrollable).dy),
      );
      expect(find.text('Cancel').hitTestable(), findsOneWidget);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(dialog, findsNothing);
      expect(unexpected, isEmpty);
      expect(tester.takeException(), isNull);
    },
  );
}
