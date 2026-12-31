import { useCallback, useEffect, useRef, useState } from "react";
import { CommandPalette } from "./CommandPalette";
import { useHotkeys } from "./keys";
import {
  StartRunDialog,
  type StartRunCloseReason,
} from "./startRun/StartRunDialog";
import { navigate, type Route } from "../routes";
import { RunDialogRouteHost } from "./evals/run/RunDialogRouteHost";
import { useMay } from "../access";

export type ConsoleOverlaysProps = {
  route: Route;
  redesignOn: boolean;
  workspaceName: string;
  onStarted: (runId: string) => void;
  onOpenPaletteRef?: (open: () => void) => void;
};

export function ConsoleOverlays({
  route,
  redesignOn,
  workspaceName,
  onStarted,
  onOpenPaletteRef,
}: ConsoleOverlaysProps) {
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [startRunOpen, setStartRunOpen] = useState(false);
  const mayDrive = useMay("drive");
  const focusReturnRef = useRef<HTMLElement | null>(null);
  const returnPathRef = useRef("/inbox");

  const rememberFocus = useCallback(() => {
    const el = document.activeElement;
    if (el instanceof HTMLElement) focusReturnRef.current = el;
  }, []);

  const restoreFocus = useCallback(() => {
    const el = focusReturnRef.current;
    focusReturnRef.current = null;
    if (el?.isConnected) {
      el.focus();
      return;
    }
  }, []);

  const openPalette = useCallback(() => {
    rememberFocus();
    setPaletteOpen(true);
  }, [rememberFocus]);

  const closePalette = useCallback(() => {
    setPaletteOpen(false);
    restoreFocus();
  }, [restoreFocus]);

  const openStartRun = useCallback(() => {
    rememberFocus();
    setPaletteOpen(false);
    setStartRunOpen(true);
  }, [rememberFocus]);

  const closeStartRun = useCallback(
    (reason?: StartRunCloseReason) => {
      setStartRunOpen(false);
      restoreFocus();
      if (reason === "started") return;
      if (route.name === "new") {
        navigate(returnPathRef.current);
      }
    },
    [route.name, restoreFocus],
  );

  useEffect(() => {
    if (route.name !== "new") {
      returnPathRef.current = `${window.location.hash.replace(/^#/, "") || "/inbox"}`;
    }
  }, [route]);

  useEffect(() => {
    onOpenPaletteRef?.(openPalette);
  }, [onOpenPaletteRef, openPalette]);

  useEffect(() => {
    if (!redesignOn) return;
    if (route.name === "new") {
      rememberFocus();
      setStartRunOpen(true);
    }
  }, [
    redesignOn,
    route.name,
    route.name === "new" ? route.taskPath : undefined,
    route.name === "new" ? route.pipelineId : undefined,
    route.name === "new" ? route.projectRoot : undefined,
    rememberFocus,
  ]);

  useHotkeys(
    [
      {
        key: "mod+,",
        scope: "global",
        when: () => redesignOn,
        allowInInput: true,
        handler: (e) => {
          e.preventDefault();
          setPaletteOpen(false);
          setStartRunOpen(false);
          navigate("/settings");
        },
      },
      {
        key: "mod+k",
        scope: "global",
        when: () => redesignOn,
        allowInInput: true,
        handler: (e) => {
          e.preventDefault();
          if (paletteOpen) closePalette();
          else openPalette();
        },
      },
      {
        key: "escape",
        scope: "global",
        when: () => redesignOn && startRunOpen,
        allowInInput: true,
        handler: (e) => {
          e.preventDefault();
          closeStartRun();
        },
      },
      {
        key: "escape",
        scope: "global",
        when: () => redesignOn && paletteOpen && !startRunOpen,
        allowInInput: true,
        handler: (e) => {
          e.preventDefault();
          closePalette();
        },
      },
    ],
    "global",
  );

  if (!redesignOn) return null;

  const initialTaskPath = route.name === "new" ? route.taskPath : undefined;
  const initialPipelinePath =
    route.name === "new" ? route.pipelineId : undefined;
  const initialProjectRoot =
    route.name === "new" ? route.projectRoot : undefined;

  return (
    <>
      <CommandPalette
        open={paletteOpen}
        onClose={closePalette}
        workspaceName={workspaceName}
        onNavigate={(path) => navigate(path)}
        onOpenStartRun={openStartRun}
      />
      <StartRunDialog
        open={startRunOpen && mayDrive}
        onClose={closeStartRun}
        onStarted={onStarted}
        initialTaskPath={initialTaskPath}
        initialPipelinePath={initialPipelinePath}
        initialProjectRoot={initialProjectRoot}
      />
      {mayDrive ? <RunDialogRouteHost route={route} /> : null}
    </>
  );
}
