import { AddIcon } from "@earendil-works/elanor-icons-react";
import { Button, Modal, SegmentedControl } from "@earendil-works/elanor-react";
import type { ProviderCatalogResponse, ProviderDetail } from "@eevee/protocol";
import { type FormEvent, useEffect, useReducer, useState } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useAbortableAsync } from "../../lib/useAbortableAsync.ts";
import { headersToRows } from "./header-rows.ts";
import { notifyAffectedRoles } from "./provider-utils.ts";
import { AddBuiltinProviderForm } from "./providers/AddBuiltinProviderForm.tsx";
import { AddCustomProviderForm } from "./providers/AddCustomProviderForm.tsx";
import {
  addProviderReducer,
  buildBuiltinOverrideRequest,
  buildCustomProviderRequest,
  buildDraftProbeRequest,
  createAddProviderState,
} from "./providers/add-provider-state.ts";

export function AddProviderModal({
  initialCatalog,
  onClose,
  onConfigured,
  onStartOAuth,
}: {
  readonly initialCatalog?: ProviderCatalogResponse;
  readonly onClose: () => void;
  readonly onConfigured: (providerId: string, detail?: ProviderDetail) => void;
  readonly onStartOAuth: (providerId: string) => void;
}) {
  const { t } = useI18n();
  const [catalog, setCatalog] = useState<ProviderCatalogResponse | undefined>(initialCatalog);
  const [loadingCatalog, setLoadingCatalog] = useState(initialCatalog === undefined);
  const [state, dispatch] = useReducer(addProviderReducer, initialCatalog, createAddProviderState);

  const { run: runCatalog } = useAbortableAsync();
  const { run: runDetail, abort: abortDetail } = useAbortableAsync();
  const { run: runProbe } = useAbortableAsync();

  useEffect(() => {
    setLoadingCatalog(true);
    void runCatalog((signal) => api.getProviderCatalog(signal))
      .then((res) => {
        if (!res) return;
        setCatalog(res);
        dispatch({ type: "syncCatalog", catalog: res });
        setLoadingCatalog(false);
      })
      .catch((err) => {
        dispatch({
          type: "setError",
          error: err instanceof Error ? err.message : String(err),
        });
        setLoadingCatalog(false);
      });
  }, [runCatalog]);

  const selectedBuiltinId = state.builtin.selectedId;
  const selectedHasOverride =
    catalog?.providers.find((item) => item.id === selectedBuiltinId)?.hasConfigOverride === true;

  useEffect(() => {
    if (!selectedBuiltinId || !selectedHasOverride) {
      abortDetail();
      return;
    }
    void runDetail((signal) => api.getProviderDetail(selectedBuiltinId, signal))
      .then((res) => {
        if (!res) return;
        dispatch({
          type: "patchBuiltin",
          patch: {
            baseUrl: res.provider.config?.baseUrl ?? "",
            headers: headersToRows(res.provider.config?.headers),
          },
        });
      })
      .catch((err) => {
        dispatch({
          type: "setError",
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }, [selectedBuiltinId, selectedHasOverride, runDetail, abortDetail]);

  const builtinProviders = catalog?.providers ?? [];
  const selectedBuiltin = builtinProviders.find((item) => item.id === selectedBuiltinId);
  const checkedModels = state.probe.models.filter(
    (model) => state.probe.selected[model.id] === true,
  );

  const saveBuiltinGatewayOverrides = async (
    providerId: string,
  ): Promise<ProviderDetail | undefined> => {
    const patch = buildBuiltinOverrideRequest(state.builtin);
    if (!patch) return undefined;
    const response = await api.updateProvider(providerId, patch);
    notifyAffectedRoles(response.affectedRoles, t);
    return response.provider;
  };

  const handleSaveBuiltin = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedBuiltin) return;
    dispatch({ type: "setSaving", saving: true });
    dispatch({ type: "setError", error: undefined });
    try {
      const key = state.builtin.apiKey.trim();
      const overridePatch = buildBuiltinOverrideRequest(state.builtin);
      if (!key && !overridePatch) {
        throw new Error(t("providers.addModal.builtinValidation"));
      }
      let detail: ProviderDetail | undefined;
      if (overridePatch) {
        const res = await api.updateProvider(selectedBuiltin.id, overridePatch);
        notifyAffectedRoles(res.affectedRoles, t);
        detail = res.provider;
      }
      if (key) {
        await api.setProviderApiKey(selectedBuiltin.id, { key });
      }
      if (key || !detail) {
        detail = (await api.getProviderDetail(selectedBuiltin.id)).provider;
      }
      onConfigured(selectedBuiltin.id, detail);
      onClose();
    } catch (err) {
      dispatch({
        type: "setError",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      dispatch({ type: "setSaving", saving: false });
    }
  };

  const handleBuiltinOAuth = async () => {
    if (!selectedBuiltin) return;
    dispatch({ type: "setSaving", saving: true });
    dispatch({ type: "setError", error: undefined });
    try {
      const detail = await saveBuiltinGatewayOverrides(selectedBuiltin.id);
      onConfigured(selectedBuiltin.id, detail);
      onClose();
      onStartOAuth(selectedBuiltin.id);
    } catch (err) {
      dispatch({
        type: "setError",
        error: err instanceof Error ? err.message : String(err),
      });
      dispatch({ type: "setSaving", saving: false });
    }
  };

  const runProbeDraft = async () => {
    let request: ReturnType<typeof buildDraftProbeRequest>;
    try {
      request = buildDraftProbeRequest(state.custom);
    } catch (err) {
      dispatch({ type: "setError", error: undefined });
      dispatch({
        type: "patchProbe",
        patch: { error: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    dispatch({ type: "startProbe" });
    try {
      const response = await runProbe((signal) => api.probeDraftProvider(request, signal));
      if (!response) return;
      dispatch({
        type: "finishProbe",
        catalogUrl: response.catalogUrl,
        truncated: response.truncated,
        models: response.models,
        error: response.error,
      });
    } catch (err) {
      dispatch({
        type: "failProbe",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleCreateCustom = async (event: FormEvent) => {
    event.preventDefault();
    dispatch({ type: "setSaving", saving: true });
    dispatch({ type: "setError", error: undefined });
    try {
      const request = buildCustomProviderRequest(state.custom, checkedModels);
      const response = await api.createProvider(request);
      onConfigured(response.provider.id, response.provider);
      onClose();
    } catch (err) {
      dispatch({
        type: "setError",
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      dispatch({ type: "setSaving", saving: false });
    }
  };

  return (
    <Modal.Root open onOpenChange={(open) => !open && onClose()}>
      <Modal.Portal>
        <Modal.Backdrop />
        <Modal.Viewport>
          <Modal.Popup className="ev-add-provider-dialog">
            <Modal.Title>{t("providers.addModal.title")}</Modal.Title>
            <div className="ev-settings-head" style={{ flex: "none" }}>
              <SegmentedControl.Root
                density="compact"
                value={[state.mode]}
                onValueChange={(values) => {
                  const next = values[0];
                  if (next === "builtin" || next === "custom") {
                    dispatch({ type: "setMode", mode: next });
                  }
                }}
              >
                <SegmentedControl.Item value="builtin">
                  {t("providers.addModal.modeBuiltin")}
                </SegmentedControl.Item>
                <SegmentedControl.Item value="custom">
                  {t("providers.addModal.modeCustom")}
                </SegmentedControl.Item>
              </SegmentedControl.Root>
            </div>
            {state.error && (
              <div className="ev-error-banner" style={{ flex: "none" }}>
                {state.error}
              </div>
            )}
            <Modal.Body className="ev-editor-body">
              <div className="ev-form-stack">
                {state.mode === "builtin" ? (
                  <AddBuiltinProviderForm
                    builtinProviders={builtinProviders}
                    selectedBuiltin={selectedBuiltin}
                    loadingCatalog={loadingCatalog}
                    saving={state.saving}
                    draft={state.builtin}
                    dispatch={dispatch}
                    onSubmit={(event) => void handleSaveBuiltin(event)}
                    onOAuth={() => void handleBuiltinOAuth()}
                  />
                ) : (
                  <AddCustomProviderForm
                    supportedApis={catalog?.supportedApis ?? []}
                    draft={state.custom}
                    probe={state.probe}
                    dispatch={dispatch}
                    onSubmit={(event) => void handleCreateCustom(event)}
                    onProbe={() => void runProbeDraft()}
                  />
                )}
              </div>
            </Modal.Body>
            <Modal.Actions className="ev-editor-actions">
              <Modal.Close
                render={
                  <Button type="button" hierarchy="secondary">
                    {t("common.cancel")}
                  </Button>
                }
              />
              {state.mode === "builtin" ? (
                <Button
                  type="submit"
                  form="ev-add-builtin-form"
                  hierarchy="primary"
                  disabled={!selectedBuiltin}
                  pending={state.saving}
                >
                  {t("providers.addModal.saveBuiltin")}
                </Button>
              ) : (
                <Button
                  type="submit"
                  form="ev-add-custom-form"
                  hierarchy="primary"
                  iconStart={<AddIcon width={15} height={15} />}
                  pending={state.saving}
                >
                  {checkedModels.length > 0
                    ? t("providers.addModal.createAndImport", { count: checkedModels.length })
                    : t("providers.addModal.createCustom")}
                </Button>
              )}
            </Modal.Actions>
          </Modal.Popup>
        </Modal.Viewport>
      </Modal.Portal>
    </Modal.Root>
  );
}
