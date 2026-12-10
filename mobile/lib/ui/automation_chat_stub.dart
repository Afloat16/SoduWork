import 'package:flutter/material.dart';
import '../models/work_models.dart';
import '../core/cloud_conversation_request.dart';
import 'automation_editor.dart';

Future<AutomationSchedule?> showAutomationChat(
  BuildContext context, {
  WorkTask? source,
}) => showAutomationEditor(
  context,
  initialValues: source == null
      ? null
      : {
          'title': source.title,
          'note': [
            source.note,
            ...source.acceptanceCriteria,
          ].where((s) => s.isNotEmpty).join('\n'),
          'repoId': source.repoId,
          'sourceRequirement': {
            'id': source.id,
            'requirementVersion': source.requirementVersion,
          },
          'creationRequestId': mobileRequestId(),
        },
);
