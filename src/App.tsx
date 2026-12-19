import { useCallback, useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import { OrderedCaptureBuffer } from "./orderedCaptureBuffer";
import { controlDetails, createGuidePdf } from "./pdfGuide";
import "./App.css";

type WindowInfo = {
  id: number;
  processId: number;
  title: string;
  appName: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

type ControlInfo = {
  name: string | null;
  controlType: string | null;
  automationId: string | null;
  className: string | null;
  frameworkId: string | null;
  uiPath: string[];
};

type TargetAction = {
  windowId: number;
  windowTitle: string;
  x: number;
  y: number;
  action: string;
  highlightClick: boolean;
  control: ControlInfo | null;
  controlLookupWarning: string | null;
};

type CaptureResult = {
  sequence: number;
  action: TargetAction;
  screenshot?: string;
  error?: string;
};

type GuideStep = {
  id: string;
  title: string;
  path: string;
  control: ControlInfo | null;
  notes: string;
  screenshot: string;
};

function safeFilename(value: string) {
  return (
    value
      .trim()
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
      .replace(/\s+/g, "-")
      .slice(0, 80) || "workflow-guide"
  );
}

var filename = ""
function describeAction(action: TargetAction) {
  const controlType = action.control?.controlType;
  const subject = action.control?.name
    ? `"${action.control.name}"`
    : controlType
      ? `the ${controlType}`
      : `the control at ${action.x}, ${action.y}`;
     if (!filename) filename = safeFilename(subject +" walkthrough")
  const preposition = action.action.startsWith("Mouse wheel") ? "over" : "on";
  return `${action.action} ${preposition} ${subject}`;
}


async function writePdfFile(blob: Blob, path: string) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (bytes.byteLength === 0) {
    throw new Error("The generated PDF guide was empty.");
  }
  await writeFile(path, bytes);
}

function App() {
  const [windows, setWindows] = useState<WindowInfo[]>([]);
  const [selectedWindowId, setSelectedWindowId] = useState<number | null>(null);
  const [target, setTarget] = useState<WindowInfo | null>(null);
  const [steps, setSteps] = useState<GuideStep[]>([]);
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null);

  const [recording, setRecording] = useState(false);
  const [sessionStarted, setSessionStarted] = useState(false);
  const [windowPickerOpen, setWindowPickerOpen] = useState(false);
  const [redactorOpen, setRedactorOpen] = useState(false);
  const [loadingWindows, setLoadingWindows] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState(false);
  const [notice, setNotice] = useState("");
  const captureBufferRef = useRef(new OrderedCaptureBuffer<CaptureResult>());
  const stepsRef = useRef(steps);
  const exportedRef = useRef(exported);
  const allowCloseRef = useRef(false);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const selectedStep = steps.find((step) => step.id === selectedStepId) ?? null;

  useEffect(() => {
    stepsRef.current = steps;
  }, [steps]);

  useEffect(() => {
    exportedRef.current = exported;
  }, [exported]);

  useEffect(() => {
    if (!isTauri()) return;

    let active = true;
    let unlistenClick: UnlistenFn | undefined;
    let unlistenError: UnlistenFn | undefined;

    listen<CaptureResult>("captured-action", (event) => {
      processCapturedAction(event.payload);
    }).then((unlisten) => {
      if (active) unlistenClick = unlisten;
      else unlisten();
    });

    listen<string>("capture-error", (event) => {
      setNotice(event.payload);
    }).then((unlisten) => {
      if (active) unlistenError = unlisten;
      else unlisten();
    });

    const closeListener = getCurrentWindow().onCloseRequested(async (event) => {
      if (
        allowCloseRef.current ||
        stepsRef.current.length === 0 ||
        exportedRef.current
      ) {
        return;
      }

      event.preventDefault();
      const shouldClose = await ask(
        "This guide has not been exported. Closing JXR will discard this recording.",
        {
          title: "Discard this guide?",
          kind: "warning",
          okLabel: "Discard guide",
          cancelLabel: "Keep editing",
        },
      );
      if (shouldClose) {
        allowCloseRef.current = true;
        try {
          await getCurrentWindow().destroy();
        } catch (error) {
          allowCloseRef.current = false;
          setNotice(`Could not close JXR: ${String(error)}`);
        }
      }
    });

    return () => {
      active = false;
      unlistenClick?.();
      unlistenError?.();
      void closeListener.then((unlisten) => unlisten());
    };
  }, []);

  const processCapturedAction = useCallback((captured: CaptureResult) => {
    for (const ready of captureBufferRef.current.push(captured)) {
      if (!ready.screenshot) {
        setNotice(`Screenshot capture failed: ${ready.error ?? "unknown error"}`);
        continue;
      }

      const id = crypto.randomUUID();
      const number = stepsRef.current.length + 1;
      const step: GuideStep = {
        id,
        title: `Step ${String(number).padStart(2, "0")}`,
        path: describeAction(ready.action),
        control: ready.action.control,
        notes: "",
        screenshot: `data:image/jpeg;base64,${ready.screenshot}`,
      };
      stepsRef.current = [...stepsRef.current, step];
      setSteps(stepsRef.current);
      setSelectedStepId(id);
      setExported(false);
      setNotice(ready.action.controlLookupWarning ?? "");
    }
  }, []);

  async function refreshWindows() {
    setLoadingWindows(true);
    setNotice("");
    try {
      const result = await invoke<WindowInfo[]>("list_windows");
      setWindows(result);
      setSelectedWindowId((current) =>
        current !== null && result.some((item) => item.id === current)
          ? current
          : (result[0]?.id ?? null),
      );
    } catch (error) {
      setNotice(`Could not list open windows: ${String(error)}`);
    } finally {
      setLoadingWindows(false);
    }
  }

  async function startRecording(windowId: number) {
    setNotice("");
    try {
      const windowInfo = await invoke<WindowInfo>("start_recording", {
        windowId,
      });
      setTarget(windowInfo);
      setSelectedWindowId(windowInfo.id);
      setRecording(true);
      setSessionStarted(true);
      setWindowPickerOpen(false);
    } catch (error) {
      setNotice(`Could not start recording: ${String(error)}`);
    }
  }

  async function togglePause() {
    try {
      await invoke("set_recording", { active: !recording });
      setRecording(!recording);
    } catch (error) {
      setNotice(`Could not change recording state: ${String(error)}`);
    }
  }

  async function stopRecording() {
    try {
      await invoke("stop_recording");
      setRecording(false);
      setSessionStarted(false);
    } catch (error) {
      setNotice(`Could not stop recording: ${String(error)}`);
    }
  }

  function updateStep(id: string, updates: Partial<GuideStep>) {
    setSteps((current) => {
      const next = current.map((step) =>
        step.id === id ? { ...step, ...updates } : step,
      );
      stepsRef.current = next;
      return next;
    });
    setExported(false);
  }

  function moveStep(id: string, direction: -1 | 1) {
    setSteps((current) => {
      const index = current.findIndex((step) => step.id === id);
      const nextIndex = index + direction;
      if (index < 0 || nextIndex < 0 || nextIndex >= current.length)
        return current;
      const next = [...current];
      [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
      stepsRef.current = next;
      return next;
    });
    setExported(false);
  }

  function deleteStep(id: string) {
    if (selectedStepId === id) {
      const remainingSteps = steps.filter((step) => step.id !== id);
      setSelectedStepId(remainingSteps[0]?.id ?? null);
    }
    setSteps((current) => {
      const next = current.filter((step) => step.id !== id);
      stepsRef.current = next;
      if (next.length === 0) filename = "";
      return next;
    });
    setExported(false);
  }

  function addScreenshot(file?: File) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        setNotice("The selected image could not be read.");
        return;
      }
      const id = crypto.randomUUID();
      const image = new Image();
      image.onload = () => {
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const context = canvas.getContext("2d");
        if (!context) {
          setNotice("The selected image could not be prepared.");
          return;
        }
        context.drawImage(image, 0, 0);
        const step: GuideStep = {
          id,
          title: `Step ${String(stepsRef.current.length + 1).padStart(2, "0")}`,
          path: "Added screenshot / describe the navigation",
          control: null,
          notes: "",
          screenshot: canvas.toDataURL("image/png"),
        };
        const next = [...stepsRef.current, step];
        stepsRef.current = next;
        setSteps(next);
        setSelectedStepId(id);
        setExported(false);
        setNotice("");
      };
      image.onerror = () =>
        setNotice("The selected image could not be decoded.");
      image.src = reader.result;
    };
    reader.onerror = () => setNotice("The selected image could not be read.");
    reader.readAsDataURL(file);
  }

  async function exportGuide() {
    if (steps.length === 0 || recording) return;
    setExporting(true);
    setNotice("");

    try {
  
      const path = await save({
        title: "Export workflow guide",
        defaultPath: `${filename || "workflow-guide"}.pdf`,
        filters: [{ name: "PDF document", extensions: ["pdf"] }],
      });
      if (!path) return;
      const pdfPath = path.toLowerCase().endsWith(".pdf")
        ? path
        : `${path}.pdf`;

      const pdfBlob = await createGuidePdf(steps);
      await writePdfFile(pdfBlob, pdfPath);
      setExported(true);
      setNotice("Guide exported as a PDF.");
      alert("Guide exported successfully!");
    } catch (error) {
      setNotice(`Export failed: ${String(error)}`);
    } finally {
      setExporting(false);
    }
  }

  const activeStepIndex = selectedStep
    ? steps.findIndex((step) => step.id === selectedStep.id)
    : -1;

  return (
    <main className="app-shell">

      <section className="main-area">
        <header className="topbar">
          <div className="breadcrumb">
            <span>GUIDES</span>
          </div>
          <div className="topbar-actions">
            <div
              className={`record-status ${recording ? "record-status-live" : ""}`}
            >
              <span className="record-dot" />
              {recording ? "Recording" : sessionStarted ? "Paused" : "Ready"}
            </div>
            <button
              className="button button-export"
              type="button"
              disabled={steps.length === 0 || recording || exporting}
              onClick={() => void exportGuide()}
            >
              {exporting
                ? "Preparing…"
                : exported
                  ? "Export again"
                  : "Export guide"}
              <span aria-hidden="true">↗</span>
            </button>
          </div>
        </header>

        <div className="page-scroll">
          <section className="page-heading">
            
            <div className="session-metric">
              <strong>{String(steps.length).padStart(2, "0")}</strong>
              <span>
                DOCUMENTED
                <br />
                STEPS
              </span>
            </div>
          </section>

          <section className="recorder-bar">
            <div className="target-summary">
              <div className="target-icon" aria-hidden="true">
                ▣
              </div>
              <div className="target-copy">
                <span className="field-label">CAPTURE TARGET</span>
                <strong>
                  {target?.title || "Choose an application window"}
                </strong>
                <small>
                  {target
                    ? target.appName
                    : "Only mouse actions inside this window are recorded"}
                </small>
              </div>
              <button
                className="button button-quiet"
                type="button"
                disabled={recording}
                onClick={() => {
                  setWindowPickerOpen(true);
                  void refreshWindows();
                }}
              >
                {target ? "Change" : "Choose window"}
              </button>
            </div>

            <div className="record-controls">
              {recording ? (
                <>
                  <button
                    className="button button-pause"
                    type="button"
                    onClick={() => void togglePause()}
                  >
                    <span aria-hidden="true">Ⅱ</span> Pause
                  </button>
                  <button
                    className="button button-stop"
                    type="button"
                    onClick={() => void stopRecording()}
                  >
                    <span aria-hidden="true">■</span> Stop
                  </button>
                </>
              ) : sessionStarted ? (
                <>
                  <button
                    className="button button-record"
                    type="button"
                    onClick={() => void togglePause()}
                  >
                    <span className="record-dot" /> Resume
                  </button>
                  <button
                    className="button button-stop"
                    type="button"
                    onClick={() => void stopRecording()}
                  >
                    <span aria-hidden="true">■</span> Stop
                  </button>
                </>
              ) : (
                <button
                  className="button button-record"
                  type="button"
                  onClick={() => {
                    if (target) void startRecording(target.id);
                    else {
                      setWindowPickerOpen(true);
                      void refreshWindows();
                    }
                  }}
                >
                  <span className="record-dot" />{" "}
                  {steps.length ? "Record more" : "Start recording"}
                </button>
              )}
            </div>
          </section>

          {notice && (
            <div
              className={`notice ${notice.startsWith("Guide exported") ? "notice-success" : ""}`}
              role="status"
            >
              <span>{notice.startsWith("Guide exported") ? "✓" : "!"}</span>
              <p>{notice}</p>
              <button
                type="button"
                aria-label="Dismiss message"
                onClick={() => setNotice("")}
              >
                ×
              </button>
            </div>
          )}

          <div className="workbench">
            <section className="steps-panel">
              <div className="panel-heading">
                <div>
                  <span className="panel-kicker">THE SEQUENCE</span>
                  <h2>Recorded steps</h2>
                </div>
                <span className="step-count">
                  {String(steps.length).padStart(2, "0")}
                </span>
              </div>

              {steps.length === 0 ? (
                <div className="empty-steps">
                  <div className="empty-mark" aria-hidden="true">
                    <span>01</span>
                    <i />
                    <span>02</span>
                    <i />
                    <span>03</span>
                  </div>
                  <strong className="preview-empty-title">Waiting for first capture</strong>
                  <small >
                    Choose the system window and start recording. Clicks in that
                    window will appear here.
                  </small>
                  <button
                    className="text-button"
                    type="button"
                    onClick={() => imageInputRef.current?.click()}
                  >
                    Add a screenshot instead <span aria-hidden="true">→</span>
                  </button>
                </div>
              ) : (
                <div className="steps-list">
                  {steps.map((step, index) => (
                    <div className="step-card-row" key={step.id}>
                      <button
                        className={`step-card ${step.id === selectedStepId ? "step-card-selected" : ""}`}
                        type="button"
                        onClick={() => setSelectedStepId(step.id)}
                      >
                        <span className="step-number">
                          {String(index + 1).padStart(2, "0")}
                        </span>
                        <img
                          src={step.screenshot}
                          alt=""
                          className="step-thumbnail"
                        />
                        <span className="step-card-copy">
                          <strong>{step.title || `Step ${index + 1}`}</strong>
                          <small>
                            {step.path || "Navigation path not set"}
                          </small>
                        </span>
                        <span className="step-chevron" aria-hidden="true">
                          ↗
                        </span>
                      </button>
                      <button
                        className="step-card-delete"
                        type="button"
                        aria-label={`Delete Step ${String(index + 1).padStart(2, "0")}`}
                        title={`Delete Step ${String(index + 1).padStart(2, "0")}`}
                        onClick={() => deleteStep(step.id)}
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <button
                className="add-screenshot"
                type="button"
                onClick={() => imageInputRef.current?.click()}
              >
                <span aria-hidden="true">＋</span> Add screenshot
              </button>
              <input
                ref={imageInputRef}
                className="visually-hidden"
                type="file"
                accept="image/*"
                onChange={(event) => {
                  addScreenshot(event.currentTarget.files?.[0]);
                  event.currentTarget.value = "";
                }}
              />
            </section>

            <section className="preview-panel">
              <div className="panel-heading preview-heading">
                <div>
                  <span className="panel-kicker">SCREEN EVIDENCE</span>
                  <h2>
                    {selectedStep
                      ? "Capture preview"
                      : "Waiting for first capture"}
                  </h2>
                </div>
                {selectedStep && (
                  <button
                    className="button button-quiet"
                    type="button"
                    onClick={() => setRedactorOpen(true)}
                  >
                    Edit Image
                  </button>
                )}
              </div>

              {selectedStep ? (
                <div className="screenshot-stage">
                  <img
                    src={selectedStep.screenshot}
                    alt={`Screenshot for ${selectedStep.title}`}
                  />
                  <div className="image-caption">
                    <span>
                      SCREENSHOT {String(activeStepIndex + 1).padStart(2, "0")}
                    </span>
                    <span>LOCAL SESSION</span>
                  </div>
                </div>
              ) : (
                <div className="preview-empty empty-steps">
                  <div className="crosshair" aria-hidden="true">
                    <span />
                    <i />
                  </div>
                  <strong className="preview-empty-title">Click a step to see its screenshot</strong>
                  <small className="">
                    Screenshots are captured automatically when you click in the
                    target window.
                  </small>
                
                  {recording && (
                    <span className="listening-indicator">
                      <i /> Listening for mouse actions
                    </span>
                  )}
                </div>
              )}
            
            </section>

            <aside className="inspector">
              <div className="panel-heading inspector-heading">
                <div>
                  <span className="panel-kicker">STEP DETAILS</span>
                  <h2>
                    {selectedStep
                      ? `Step ${String(activeStepIndex + 1).padStart(2, "0")}`
                      : "Guide notes"}
                  </h2>
                </div>
                {selectedStep && (
                  <div className="step-order">
                    <button
                      type="button"
                      aria-label="Move step up"
                      disabled={activeStepIndex <= 0}
                      onClick={() => moveStep(selectedStep.id, -1)}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      aria-label="Move step down"
                      disabled={activeStepIndex >= steps.length - 1}
                      onClick={() => moveStep(selectedStep.id, 1)}
                    >
                      ↓
                    </button>
                  </div>
                )}
              </div>

              {selectedStep ? (
                <div className="inspector-form">
                  <label>
                    <span>STEP TITLE</span>
                    <input
                      value={selectedStep.title}
                      onChange={(event) =>
                        updateStep(selectedStep.id, {
                          title: event.currentTarget.value,
                        })
                      }
                      placeholder="Name this action"
                    />
                  </label>
                  <label>
                    <span>NAVIGATION PATH</span>
                    <textarea
                      value={selectedStep.path}
                      onChange={(event) =>
                        updateStep(selectedStep.id, {
                          path: event.currentTarget.value,
                        })
                      }
                      rows={3}
                      placeholder="e.g. Members → Member Master File → New"
                    />
                    <small>
                      Accessible labels are used when available; otherwise
                      coordinates are saved. Input values are not read.
                    </small>
                  </label>
                  {controlDetails(selectedStep.control).length > 0 && (
                    <div className="control-metadata">
                      <span>CAPTURED UI ELEMENT</span>
                      {controlDetails(selectedStep.control).map((detail) => (
                        <p key={detail}>{detail}</p>
                      ))}
                    </div>
                  )}
                  <label>
                    <span>INSTRUCTIONS & NOTES</span>
                    <textarea
                      className="notes-area"
                      value={selectedStep.notes}
                      onChange={(event) =>
                        updateStep(selectedStep.id, {
                          notes: event.currentTarget.value,
                        })
                      }
                      rows={6}
                      placeholder="Explain what to do, what to enter, or what should happen next…"
                    />
                  </label>
                  <div className="privacy-callout">
                    <span aria-hidden="true">✳</span>
                    <p>
                      Review and redact member data or other visible windows
                      before sharing.
                    </p>
                  </div>
                  <button
                    className="delete-step"
                    type="button"
                    onClick={() => deleteStep(selectedStep.id)}
                  >
                    Remove this step
                  </button>
                </div>
              ) : (
                <div className="inspector-empty empty-steps">
                  <strong className="preview-empty-title">Click a step to edit its details</strong>
                  <small className="">
                    You can add a title, describe the navigation path, and
                    provide instructions or notes for each step.
                  </small>
                </div>
              )}
              <div className="export-note">
                <span>
                  Export saves
                  <br />
                  <strong>a PDF guide</strong>
                </span>
              </div>
            </aside>
          </div>

          <footer className="page-footer">
            <span>
              JXR <i>·</i>
            </span>
            <span>
              {recording
                ? "Click the a window to document record"
                : ""}
            </span>
          </footer>
        </div>
      </section>

      {windowPickerOpen && (
        <div
          className="modal-backdrop"
          onMouseDown={() => setWindowPickerOpen(false)}
        >
          <section
            className="window-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="window-modal-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <div className="modal-topline">
              <span>STEP 01 / CAPTURE TARGET</span>
              <button
                type="button"
                aria-label="Close window picker"
                onClick={() => setWindowPickerOpen(false)}
              >
                ×
              </button>
            </div>
            <h2 id="window-modal-title">Choose a system window</h2>
            <p className="modal-description">
              JXR captures mouse actions and screenshots from this
              application and its related windows.
            </p>
            <div className="window-list">
              {loadingWindows ? (
                <div className="window-list-empty">
                  <span className="spinner" /> Finding open windows…
                </div>
              ) : windows.length === 0 ? (
                <div className="window-list-empty">
                  No eligible windows found. Open the Xtreme, then
                  refresh.
                </div>
              ) : (
                windows.map((item) => (
                  <button
                    type="button"
                    key={item.id}
                    className={`window-option ${selectedWindowId === item.id ? "window-option-selected" : ""}`}
                    onClick={() => setSelectedWindowId(item.id)}
                  >
                    <span className="window-option-icon" aria-hidden="true">
                      ▣
                    </span>
                    <span className="window-option-copy">
                      <strong>{item.title}</strong>
                      <small>
                        {item.appName} <i>·</i> {item.width} × {item.height}
                      </small>
                    </span>
                    <span className="radio-mark" />
                  </button>
                ))
              )}
            </div>
            <div className="modal-footer">
              <button
                className="button button-quiet"
                type="button"
                onClick={() => void refreshWindows()}
              >
                Refresh list
              </button>
              <button
                className="button button-record"
                type="button"
                disabled={selectedWindowId === null || loadingWindows}
                onClick={() =>
                  selectedWindowId !== null &&
                  void startRecording(selectedWindowId)
                }
              >
                <span className="record-dot" /> Start recording
              </button>
            </div>
          </section>
        </div>
      )}

      {redactorOpen && selectedStep && (
        <RedactionDialog
          screenshot={selectedStep.screenshot}
          onCancel={() => setRedactorOpen(false)}
          onApply={(screenshot) => {
            updateStep(selectedStep.id, { screenshot });
            setRedactorOpen(false);
          }}
        />
      )}
    </main>
  );
}

type RedactionDialogProps = {
  screenshot: string;
  onCancel: () => void;
  onApply: (screenshot: string) => void;
};

function RedactionDialog({
  screenshot,
  onCancel,
  onApply,
}: RedactionDialogProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const startRef = useRef<{ x: number; y: number } | null>(null);
  const [drag, setDrag] = useState<{
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [maskCount, setMaskCount] = useState(0);

  useEffect(() => {
    const image = new Image();
    image.onload = () => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      canvas.getContext("2d")?.drawImage(image, 0, 0);
      imageRef.current = image;
    };
    image.src = screenshot;
  }, [screenshot]);

  function pointerPoint(event: ReactPointerEvent<HTMLCanvasElement>) {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const bounds = canvas.getBoundingClientRect();
    return {
      x: Math.max(
        0,
        Math.min(
          canvas.width,
          ((event.clientX - bounds.left) * canvas.width) / bounds.width,
        ),
      ),
      y: Math.max(
        0,
        Math.min(
          canvas.height,
          ((event.clientY - bounds.top) * canvas.height) / bounds.height,
        ),
      ),
    };
  }

  function handlePointerDown(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (!imageRef.current) return;
    const point = pointerPoint(event);
    startRef.current = point;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ x: point.x, y: point.y, width: 0, height: 0 });
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLCanvasElement>) {
    const start = startRef.current;
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!start || !canvas || !image) return;
    const point = pointerPoint(event);
    const next = {
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    };
    setDrag(next);
    const context = canvas.getContext("2d");
    if (!context) return;
    context.drawImage(image, 0, 0);
    context.fillStyle = "#080a08";
    context.fillRect(next.x, next.y, next.width, next.height);
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLCanvasElement>) {
    const start = startRef.current;
    const canvas = canvasRef.current;
    const image = imageRef.current;
    if (!start || !canvas || !image) return;
    const point = pointerPoint(event);
    const next = {
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    };
    const context = canvas.getContext("2d");
    if (context && next.width > 4 && next.height > 4) {
      context.drawImage(image, 0, 0);
      context.fillStyle = "#080a08";
      context.fillRect(next.x, next.y, next.width, next.height);
      imageRef.current = new Image();
      imageRef.current.onload = () => {
        const currentCanvas = canvasRef.current;
        if (currentCanvas)
          currentCanvas.getContext("2d")?.drawImage(imageRef.current!, 0, 0);
      };
      imageRef.current.src = canvas.toDataURL("image/png");
      setMaskCount((count) => count + 1);
    }
    startRef.current = null;
    setDrag(null);
  }

  return (
    <div className="modal-backdrop redaction-backdrop" onMouseDown={onCancel}>
      <section
        className="redaction-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="redaction-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="modal-topline">
          <span>PRIVACY REVIEW / SCREENSHOT</span>
          <button
            type="button"
            aria-label="Close redaction editor"
            onClick={onCancel}
          >
            ×
          </button>
        </div>
        <h2 id="redaction-title">Mask sensitive details</h2>
        <p className="modal-description">
          Drag across private information to permanently cover it in this guide
          image.
        </p>
        <div className="redaction-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="redaction-canvas"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          />
          {drag && (
            <span className="redaction-hint">Release to apply mask</span>
          )}
        </div>
        <div className="redaction-footer">
          <span>
            {maskCount
              ? `${maskCount} mask${maskCount === 1 ? "" : "s"} added`
              : "Draw a rectangle over any information to hide."}
          </span>
          <div>
            <button
              className="button button-quiet"
              type="button"
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              className="button button-record"
              type="button"
              disabled={maskCount === 0}
              onClick={() => {
                const canvas = canvasRef.current;
                if (canvas) onApply(canvas.toDataURL("image/png"));
              }}
            >
              Apply masks
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

export default App;
