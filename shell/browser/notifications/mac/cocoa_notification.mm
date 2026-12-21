// Copyright (c) 2015 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/notifications/mac/cocoa_notification.h"

#include <string>
#include <utility>

#include "base/apple/foundation_util.h"
#include "base/files/file_util.h"
#include "base/files/scoped_temp_file.h"
#include "base/logging.h"
#include "base/mac/mac_util.h"
#include "base/memory/ref_counted_memory.h"
#include "base/strings/sys_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "grit/electron_resources.h"
#include "shell/browser/notifications/notification_delegate.h"
#include "shell/browser/notifications/notification_presenter.h"
#include "skia/ext/skia_utils_mac.h"
#include "ui/base/l10n/l10n_util_mac.h"
#include "ui/gfx/image/image.h"

#import <AppKit/AppKit.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

namespace electron {

namespace {

base::ScopedTempFile WriteNotificationIconToTempFile(const gfx::Image& icon) {
  scoped_refptr<base::RefCountedMemory> data = icon.As1xPNGBytes();
  if (!data || data->size() == 0)
    return {};

  base::ScopedTempFile temp_file;
  if (!temp_file.Create() || !base::WriteFile(temp_file.path(), *data))
    return {};

  return temp_file;
}

}  // namespace

CocoaNotification::CocoaNotification(NotificationDelegate* delegate,
                                     NotificationPresenter* presenter)
    : Notification(delegate, presenter) {}

CocoaNotification::~CocoaNotification() {
  // Don't remove from Notification Center if this was a restored notification.
  // Restored notifications are observed, not owned — destruction should just
  // disconnect the event handler, not remove the visible notification.
  if (notification_request_ && !is_restored_)
    [[UNUserNotificationCenter currentNotificationCenter]
        removeDeliveredNotificationsWithIdentifiers:@[
          notification_request_.identifier
        ]];
}

void CocoaNotification::Show(const NotificationOptions& options) {
  UNMutableNotificationContent* content =
      [[UNMutableNotificationContent alloc] init];

  content.title = base::SysUTF16ToNSString(options.title);
  content.subtitle = base::SysUTF16ToNSString(options.subtitle);
  content.body = base::SysUTF16ToNSString(options.msg);

  if (!options.group_id.empty()) {
    content.threadIdentifier = base::SysUTF8ToNSString(options.group_id);
  }

  // Time Sensitive only takes effect when the app is signed with the
  // com.apple.developer.usernotifications.time-sensitive entitlement. Other
  // urgency values keep the system default interruption level.
  if (options.urgency == u"critical") {
    content.interruptionLevel = UNNotificationInterruptionLevelTimeSensitive;
  }

  if (options.silent) {
    content.sound = nil;
  } else if (options.sound.empty()) {
    content.sound = [UNNotificationSound defaultSound];
  } else {
    content.sound = [UNNotificationSound
        soundNamed:base::SysUTF16ToNSString(options.sound)];
  }

  if (options.has_reply || options.actions.size() > 0 ||
      !options.close_button_text.empty()) {
    NSMutableArray* actions = [NSMutableArray array];
    NSMutableString* actionString = [NSMutableString string];

    if (options.has_reply) {
      NSString* replyTitle =
          l10n_util::GetNSString(IDS_MAC_NOTIFICATION_INLINE_REPLY_BUTTON);
      NSString* replyPlaceholder =
          base::SysUTF16ToNSString(options.reply_placeholder);
      UNNotificationAction* replyAction = [UNTextInputNotificationAction
          actionWithIdentifier:@"REPLY_ACTION"
                         title:replyTitle
                       options:UNNotificationActionOptionNone
          textInputButtonTitle:replyTitle
          textInputPlaceholder:replyPlaceholder];
      [actionString appendFormat:@"REPLY_%@_%@", replyTitle, replyPlaceholder];
      [actions addObject:replyAction];
    }

    int i = 0;
    for (const auto& action : options.actions) {
      NSString* showText = l10n_util::GetNSString(IDS_NOTIFICATION_SHOW_BUTTON);
      NSString* actionText = action.text.empty()
                                 ? showText
                                 : base::SysUTF16ToNSString(action.text);
      // Action indicies are stored in the action identifier
      UNNotificationAction* notificationAction = [UNNotificationAction
          actionWithIdentifier:[NSString stringWithFormat:@"ACTION_%d", i]
                         title:actionText
                       options:UNNotificationActionOptionNone];
      [actionString appendFormat:@"ACTION_%d_%@", i, actionText];
      [actions addObject:notificationAction];
      i++;
    }

    if (!options.close_button_text.empty()) {
      NSString* closeButtonText =
          base::SysUTF16ToNSString(options.close_button_text);
      UNNotificationAction* closeAction = [UNNotificationAction
          actionWithIdentifier:@"CLOSE_ACTION"
                         title:closeButtonText
                       options:UNNotificationActionOptionNone];
      [actionString appendFormat:@"CLOSE_%@", closeButtonText];
      [actions addObject:closeAction];
      i++;
    }

    // Categories are unique based on the actionString
    NSString* categoryIdentifier =
        [NSString stringWithFormat:@"CATEGORY_%lu", [actionString hash]];

    // UNNotificationCategoryOptionCustomDismissAction enables the notification
    // delegate to receive dismiss actions for handling
    UNNotificationCategory* category = [UNNotificationCategory
        categoryWithIdentifier:categoryIdentifier
                       actions:actions
             intentIdentifiers:@[]
                       options:UNNotificationCategoryOptionCustomDismissAction];

    UNUserNotificationCenter* center =
        [UNUserNotificationCenter currentNotificationCenter];
    [center getNotificationCategoriesWithCompletionHandler:^(
                NSSet<UNNotificationCategory*>* _Nonnull existingCategories) {
      if (![existingCategories containsObject:category]) {
        NSMutableSet* updatedCategories = [existingCategories mutableCopy];
        [updatedCategories addObject:category];
        [center setNotificationCategories:updatedCategories];
      }
    }];
    content.categoryIdentifier = categoryIdentifier;
  }

  if (!options.icon.drawsNothing()) {
    gfx::Image icon = gfx::Image::CreateFrom1xBitmap(options.icon);
    base::ThreadPool::PostTaskAndReplyWithResult(
        FROM_HERE, {base::MayBlock(), base::TaskPriority::USER_VISIBLE},
        base::BindOnce(&WriteNotificationIconToTempFile, std::move(icon)),
        base::BindOnce(
            [](base::WeakPtr<Notification> weak_self,
               UNMutableNotificationContent* content,
               base::ScopedTempFile icon_file) {
              auto* notification = weak_self.get();
              if (!notification)
                return;

              std::shared_ptr<base::ScopedTempFile> retained_icon_file;
              NSURL* url = nil;
              if (icon_file) {
                url = base::apple::FilePathToNSURL(
                    base::MakeAbsoluteFilePath(icon_file.path()));
              }

              if (url) {
                NSDictionary* attachment_options = @{
                  UNNotificationAttachmentOptionsTypeHintKey :
                      UTTypePNG.identifier
                };
                NSError* error = nil;
                UNNotificationAttachment* attachment = [UNNotificationAttachment
                    attachmentWithIdentifier:[[NSUUID UUID] UUIDString]
                                         URL:url
                                     options:attachment_options
                                       error:&error];
                if (!attachment || error) {
                  if (electron::debug_notifications) {
                    LOG(INFO) << "Notification icon attachment failed: "
                              << (error ? error.localizedDescription.UTF8String
                                        : "unknown error");
                  }
                } else {
                  content.attachments = @[ attachment ];
                  retained_icon_file = std::make_shared<base::ScopedTempFile>(
                      std::move(icon_file));
                }
              }

              auto* self = static_cast<CocoaNotification*>(notification);
              self->ScheduleNotification(content,
                                         std::move(retained_icon_file));
            },
            GetWeakPtr(), content));
  } else {
    ScheduleNotification(content);
  }
}

void CocoaNotification::ScheduleNotification(
    UNMutableNotificationContent* content,
    std::shared_ptr<base::ScopedTempFile> icon_file) {
  NSString* identifier = base::SysUTF8ToNSString(notification_id());

  UNNotificationRequest* request =
      [UNNotificationRequest requestWithIdentifier:identifier
                                           content:content
                                           trigger:nil];

  notification_request_ = request;
  if (electron::debug_notifications) {
    LOG(INFO) << "Notification created (" << [identifier UTF8String] << ")";
  }

  // A copy is needed: the block below would capture a reference by reference.
  // NOLINTNEXTLINE(performance-unnecessary-copy-initialization)
  scoped_refptr<base::SequencedTaskRunner> task_runner =
      base::SequencedTaskRunner::GetCurrentDefault();
  auto weak_self = GetWeakPtr();

  [[UNUserNotificationCenter currentNotificationCenter]
      addNotificationRequest:request
       withCompletionHandler:^(NSError* _Nullable error) {
         if (icon_file)
           icon_file->Reset();
         if (error) {
           if (electron::debug_notifications) {
             LOG(INFO) << "Error scheduling notification ("
                       << [identifier UTF8String] << ") "
                       << [error.localizedDescription UTF8String];
           }
           std::string error_description =
               base::SysNSStringToUTF8(error.localizedDescription);
           task_runner->PostTask(
               FROM_HERE, base::BindOnce(
                              [](base::WeakPtr<Notification> weak_self,
                                 std::string error_description) {
                                if (Notification* self = weak_self.get()) {
                                  self->NotificationFailed(error_description);
                                }
                              },
                              weak_self, std::move(error_description)));
         } else {
           task_runner->PostTask(
               FROM_HERE, base::BindOnce(
                              [](base::WeakPtr<Notification> weak_self) {
                                if (Notification* self = weak_self.get()) {
                                  CocoaNotification* un_self =
                                      static_cast<CocoaNotification*>(self);
                                  un_self->NotificationDisplayed();
                                }
                              },
                              weak_self));
           if (electron::debug_notifications) {
             LOG(INFO) << "Notification scheduled (" << [identifier UTF8String]
                       << ")";
           }
         }
       }];
}

void CocoaNotification::Dismiss() {
  if (notification_request_ && !is_restored_)
    [[UNUserNotificationCenter currentNotificationCenter]
        removeDeliveredNotificationsWithIdentifiers:@[
          notification_request_.identifier
        ]];

  NotificationDismissed();

  notification_request_ = nil;
}

void CocoaNotification::Restore() {
  // Create a minimal UNNotificationRequest with just the identifier so that
  // GetNotification() can match this object when the user interacts with the
  // notification in Notification Center.
  NSString* identifier = base::SysUTF8ToNSString(notification_id());
  UNMutableNotificationContent* content =
      [[UNMutableNotificationContent alloc] init];
  notification_request_ =
      [UNNotificationRequest requestWithIdentifier:identifier
                                           content:content
                                           trigger:nil];
  is_restored_ = true;

  if (electron::debug_notifications) {
    LOG(INFO) << "Notification restored (" << [identifier UTF8String] << ")";
  }
}

void CocoaNotification::NotificationDisplayed() {
  if (delegate())
    delegate()->NotificationDisplayed();

  this->LogAction("displayed");
}

void CocoaNotification::NotificationReplied(const std::string& reply) {
  if (delegate())
    delegate()->NotificationReplied(reply);

  this->LogAction("replied to");
}

void CocoaNotification::NotificationActivated(int actionIndex) {
  if (delegate())
    delegate()->NotificationAction(actionIndex, -1);

  this->LogAction("button clicked");
}

void CocoaNotification::NotificationDismissed() {
  if (delegate())
    delegate()->NotificationClosed("");

  this->LogAction("dismissed");
}

void CocoaNotification::LogAction(const char* action) {
  if (electron::debug_notifications && notification_request_) {
    NSString* identifier = [notification_request_ valueForKey:@"identifier"];
    DCHECK(identifier);
    LOG(INFO) << "Notification " << action << " (" << [identifier UTF8String]
              << ")";
  }
}

}  // namespace electron
