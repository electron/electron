// Copyright (c) 2019 GitHub, Inc.
// Use of this source code is governed by the MIT license that can be
// found in the LICENSE file.

#ifndef ELECTRON_SHELL_BROWSER_NET_NETWORK_CONTEXT_SERVICE_H_
#define ELECTRON_SHELL_BROWSER_NET_NETWORK_CONTEXT_SERVICE_H_

#include <memory>
#include <set>

#include "base/containers/unique_ptr_adapters.h"
#include "base/memory/raw_ptr.h"
#include "chrome/browser/net/proxy_config_monitor.h"
#include "components/keyed_service/core/keyed_service.h"
#include "services/cert_verifier/public/mojom/cert_verifier_service_factory.mojom-forward.h"
#include "services/network/public/mojom/network_context.mojom-forward.h"
#include "shell/browser/net/proxying_cert_verifier_service.h"

class CookieEncryptionProviderImpl;

namespace content {
class BrowserContext;
}  // namespace content

namespace electron {

class ElectronBrowserContext;

// KeyedService that initializes and provides access to the NetworkContexts for
// a BrowserContext.
class NetworkContextService : public KeyedService {
 public:
  explicit NetworkContextService(content::BrowserContext* context);
  ~NetworkContextService() override;

  NetworkContextService(const NetworkContextService&) = delete;
  NetworkContextService& operator=(const NetworkContextService&) = delete;

  void ConfigureNetworkContextParams(
      network::mojom::NetworkContextParams* network_context_params,
      cert_verifier::mojom::CertVerifierCreationParams*
          cert_verifier_creation_params);

  // Splices a ProxyingCertVerifierService for this BrowserContext between a
  // NetworkContext and its upstream CertVerifierService.
  void InterceptCertVerifierService(
      network::mojom::CertVerifierServiceRemoteParams* cert_verifier_params);

  void SetCertVerifyProc(CertVerifyProc proc);
  [[nodiscard]] constexpr const CertVerifyProc& cert_verify_proc()
      const noexcept {
    return cert_verify_proc_;
  }

  void RemoveCertVerifierService(const ProxyingCertVerifierService* service);

  void FlushProxyConfigMonitorForTesting() {
    proxy_config_monitor_.FlushForTesting();
  }

 private:
  raw_ptr<ElectronBrowserContext> browser_context_;
  ProxyConfigMonitor proxy_config_monitor_;
  std::unique_ptr<CookieEncryptionProviderImpl> cookie_encryption_provider_;
  CertVerifyProc cert_verify_proc_;
  std::set<std::unique_ptr<ProxyingCertVerifierService>,
           base::UniquePtrComparator>
      cert_verifier_services_;
};

}  // namespace electron

#endif  // ELECTRON_SHELL_BROWSER_NET_NETWORK_CONTEXT_SERVICE_H_
