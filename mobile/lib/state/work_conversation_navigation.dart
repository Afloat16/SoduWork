import 'package:flutter/foundation.dart';
import '../core/requirement_review_conversation.dart';

/// Ephemeral workspace navigation only. Execution remains authoritative on Hub.
class WorkConversationDestination {
  final String taskId, title, agentLabel, ref;
  final int identity;
  final RequirementReviewConversation? review;
  final String suggestedDraft;
  const WorkConversationDestination({
    required this.taskId,
    required this.title,
    required this.identity,
    this.agentLabel = '',
    this.ref = '',
    this.review,
    this.suggestedDraft = '',
  });

  bool resumesReviewDraft({
    required String? activeTaskId,
    required RequirementReviewConversation? draft,
  }) =>
      taskId.isEmpty &&
      activeTaskId == null &&
      review != null &&
      draft?.key == review!.key;
}

class WorkConversationNavigation extends ChangeNotifier {
  WorkConversationDestination? destination;
  void Function(WorkConversationDestination)? beforeOpen;
  final _reviews = <String, RequirementReviewConversation>{};
  final _reviewDrafts = <String, String>{};
  final _suggestedDrafts = <String, String>{};

  String takeSuggestedDraft(String? taskId) =>
      _suggestedDrafts.remove(taskId) ?? '';

  String reviewDraft(RequirementReviewConversation review, String initial) =>
      _reviewDrafts.putIfAbsent(review.key, () => initial);

  void saveReviewDraft(RequirementReviewConversation review, String text) {
    _reviewDrafts[review.key] = text;
  }

  RequirementReviewConversation? reviewForTask(String? id) => _reviews[id];

  String taskForReview(RequirementReviewConversation review) {
    for (final entry in _reviews.entries) {
      if (entry.value.key == review.key) return entry.key;
    }
    return '';
  }

  void bindReview(String id, RequirementReviewConversation review) {
    if (id.isNotEmpty && id != review.taskId) {
      _reviews[id] = review;
      _reviewDrafts.remove(review.key);
    }
  }

  void clear() {
    destination = null;
    _reviews.clear();
    _reviewDrafts.clear();
    _suggestedDrafts.clear();
  }

  bool open(WorkConversationDestination value) {
    if (!hasListeners || (value.taskId.isEmpty && value.review == null)) {
      return false;
    }
    // Validate before notifyListeners, which reports rather than rethrows errors.
    beforeOpen?.call(value);
    _suggestedDrafts.clear();
    if (value.taskId.isNotEmpty && value.suggestedDraft.isNotEmpty) {
      _suggestedDrafts[value.taskId] = value.suggestedDraft;
    }
    destination = value;
    notifyListeners();
    return true;
  }
}
