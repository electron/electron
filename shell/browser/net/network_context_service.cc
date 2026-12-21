// Copyright (c) 2019 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#include "shell/browser/net/network_context_service.h"

#include <utility>

#include "base/check.h"
#include "chrome/common/chrome_constants.h"
#include "content/public/browser/shared_cors_origin_access_list.h"
#include "content/public/common/content_features.h"
#include "electron/fuses.h"
#include "mojo/public/cpp/bindings/pending_receiver.h"
#include "mojo/public/cpp/bindings/pending_remote.h"
#include "net/http/http_util.h"
#include "net/net_buildflags.h"
#include "services/network/network_service.h"
#include "services/network/public/cpp/cookie_encryption_provider_impl.h"
#include "services/network/public/cpp/cors/origin_access_list.h"
#include "services/network/public/mojom/network_context.mojom.h"
#include "shell/browser/browser_process_impl.h"
#include "shell/browser/electron_browser_client.h"
#include "shell/browser/electron_browser_context.h"
#include "shell/browser/net/system_network_context_manager.h"

namespace electron {

namespace {

bool ShouldTriggerNetworkDataMigration() {
#if BUILDFLAG(IS_WIN)
  // On Windows, if sandbox enabled means data must be migrated.
  if (SystemNetworkContextManager::IsNetworkSandboxEnabled())
    return true;
#endif  // BUILDFLAG(IS_WIN)
  if (base::FeatureList::IsEnabled(features::kTriggerNetworkDataMigration))
    return true;
  return false;
}

}  // namespace

NetworkContextService::NetworkContextService(content::BrowserContext* context)
    : browser_context_(static_cast<ElectronBrowserContext*>(context)),
      proxy_config_monitor_(browser_context_->prefs()) {}

NetworkContextService::~NetworkContextService() = default;

void NetworkContextService::ConfigureNetworkContextParams(
    network::mojom::NetworkContextParams* network_context_params,
    cert_verifier::mojom::CertVerifierCreationParams*
        cert_verifier_creation_params) {
  bool in_memory = browser_context_->IsOffTheRecord();
  const base::FilePath& path = browser_context_->GetPath();

  g_browser_process->system_network_context_manager()
      ->ConfigureDefaultNetworkContextParams(network_context_params);

  mojo::Remote<network::mojom::SSLConfigClient> ssl_config_client;
  network_context_params->ssl_config_client_receiver =
      ssl_config_client.BindNewPipeAndPassReceiver();
  browser_context_->SetSSLConfigClient(std::move(ssl_config_client));

  network_context_params->initial_ssl_config = browser_context_->GetSSLConfig();

  network_context_params->user_agent = browser_context_->GetUserAgent();

  network_context_params->cors_origin_access_list =
      browser_context_->GetSharedCorsOriginAccessList()
          ->GetOriginAccessList()
          .CreateCorsOriginAccessPatternsList();

  network_context_params->accept_language =
      net::HttpUtil::GenerateAcceptLanguageHeader(
          ElectronBrowserClient::Get()->GetApplicationLocale().tag_string());

  // Enable the HTTP cache.
  network_context_params->http_cache_enabled =
      browser_context_->can_use_http_cache();

  network_context_params->cookie_manager_params =
      network::mojom::CookieManagerParams::New();

  // Configure on-disk storage for persistent sessions.
  if (!in_memory) {
    // Configure the HTTP cache path and size.
    network_context_params->http_cache_max_size =
        browser_context_->max_cache_size();

    network_context_params->file_paths =
        network::mojom::NetworkContextFilePaths::New();
    network_context_params->file_paths->data_directory =
        path.Append(chrome::kNetworkDataDirname);
    network_context_params->file_paths->unsandboxed_data_path = path;
    network_context_params->file_paths->trigger_migration =
        ShouldTriggerNetworkDataMigration();
    network_context_params->file_paths->http_cache_directory =
        path.Append(chrome::kCacheDirname);

    // Currently this just contains HttpServerProperties
    network_context_params->file_paths->http_server_properties_file_name =
        base::FilePath(chrome::kNetworkPersistentStateFilename);

    // Configure persistent cookie path.
    network_context_params->file_paths->cookie_database_name =
        base::FilePath(chrome::kCookieFilename);

    network_context_params->file_paths->http_server_properties_file_name =
        base::FilePath(chrome::kNetworkPersistentStateFilename);

    network_context_params->file_paths->trust_token_database_name =
        base::FilePath(chrome::kTrustTokenFilename);

    network_context_params->restore_old_session_cookies = false;
    network_context_params->persist_session_cookies = false;

    network_context_params->enable_encrypted_cookies =
        electron::fuses::IsCookieEncryptionEnabled();

    // If cookie encryption is enabled, we need to provide a cookie encryption
    // provider for the network service to use.
    if (network_context_params->enable_encrypted_cookies) {
      if (!cookie_encryption_provider_) {
        cookie_encryption_provider_ =
            std::make_unique<CookieEncryptionProviderImpl>(
                g_browser_process->os_crypt_async());
      }
      network_context_params->cookie_encryption_provider =
          cookie_encryption_provider_->BindNewRemote();
    }

    network_context_params->file_paths->transport_security_persister_file_name =
        base::FilePath(chrome::kTransportSecurityPersisterFilename);
  }

  proxy_config_monitor_.AddToNetworkContextParams(network_context_params);
}

void NetworkContextService::InterceptCertVerifierService(
    network::mojom::CertVerifierServiceRemoteParams* const
        cert_verifier_params) {
  mojo::PendingReceiver<cert_verifier::mojom::CertVerifierService>
      service_receiver;
  auto upstream_service =
      std::exchange(cert_verifier_params->cert_verifier_service,
                    service_receiver.InitWithNewPipeAndPassRemote());

  mojo::PendingRemote<cert_verifier::mojom::CertVerifierServiceClient> client;
  auto upstream_client_receiver =
      std::exchange(cert_verifier_params->cert_verifier_service_client_receiver,
                    client.InitWithNewPipeAndPassReceiver());

  cert_verifier_services_.insert(std::make_unique<ProxyingCertVerifierService>(
      this, std::move(service_receiver), std::move(client),
      std::move(upstream_service), std::move(upstream_client_receiver)));
}

void NetworkContextService::SetCertVerifyProc(CertVerifyProc proc) {
  const bool changed = !cert_verify_proc_.is_null() || !proc.is_null();
  cert_verify_proc_ = std::move(proc);
  if (changed) {
    for (const auto& service : cert_verifier_services_) {
      service->OnCertVerifyProcChanged();
    }
  }
}

void NetworkContextService::RemoveCertVerifierService(
    const ProxyingCertVerifierService* const service) {
  const auto it = cert_verifier_services_.find(service);
  CHECK(it != cert_verifier_services_.end());
  cert_verifier_services_.erase(it);
}

}  // namespace electron
