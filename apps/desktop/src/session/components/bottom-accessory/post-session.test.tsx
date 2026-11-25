import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PostSessionAccessory } from "./post-session";

const {
  audioPathMock,
  useTranscriptScreenMock,
  useRunBatchMock,
  useListenerMock,
  runBatchMock,
  handleBatchFailedMock,
} = vi.hoisted(() => ({
  audioPathMock: vi.fn(),
  useTranscriptScreenMock: vi.fn(),
  useRunBatchMock: vi.fn(),
  useListenerMock: vi.fn(),
  runBatchMock: vi.fn(),
  handleBatchFailedMock: vi.fn(),
}));

vi.mock("@hypr/plugin-fs-sync", () => ({
  commands: {
    audioPath: audioPathMock,
  },
}));

vi.mock("@hypr/ui/components/ui/button", () => ({
  Button: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));

vi.mock("@hypr/ui/components/ui/spinner", () => ({
  Spinner: () => <div data-testid="spinner" />,
}));

vi.mock("@hypr/ui/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("~/audio-player", () => ({
  Timeline: () => <div data-testid="timeline" />,
  TimelineShell: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  TimelineMeta: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
  useAudioPlayer: () => ({
    audioExists: true,
    deleteRecording: vi.fn(),
    isDeletingRecording: false,
  }),
}));

vi.mock("~/session/components/note-input/transcript", () => ({
  Transcript: () => <div data-testid="transcript" />,
}));

vi.mock("~/session/components/note-input/transcript/state", () => ({
  useTranscriptScreen: useTranscriptScreenMock,
}));

vi.mock("~/store/tinybase/store/main", () => ({
  UI: {
    useStore: vi.fn(() => null),
    useIndexes: vi.fn(() => null),
  },
}));

vi.mock("~/stt/contexts", () => ({
  useListener: useListenerMock,
}));

vi.mock("~/stt/useRunBatch", () => ({
  useRunBatch: useRunBatchMock,
  isStoppedTranscriptionError: vi.fn(() => false),
}));

vi.mock("~/stt/useUploadFile", () => ({
  useUploadFile: vi.fn(() => ({
    uploadAudio: vi.fn(),
  })),
}));

describe("PostSessionAccessory", () => {
  beforeEach(() => {
    cleanup();
    vi.clearAllMocks();

    audioPathMock.mockResolvedValue({
      status: "ok",
      data: "/tmp/session.wav",
    });

    useTranscriptScreenMock.mockReturnValue({
      kind: "ready",
      transcriptIds: ["transcript-1"],
      liveSegments: [],
      currentActive: false,
    });

    runBatchMock.mockResolvedValue(undefined);
    useRunBatchMock.mockReturnValue(runBatchMock);

    useListenerMock.mockImplementation((selector) =>
      selector({
        handleBatchFailed: handleBatchFailedMock,
        getSessionMode: vi.fn(() => "inactive"),
        canStartLiveSession: vi.fn(() => true),
        stopTranscription: vi.fn(),
      }),
    );
  });

  it("starts transcription without local batch state bookkeeping", async () => {
    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript={false}
        isTranscriptExpanded
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Generate" }));

    await waitFor(() => {
      expect(audioPathMock).toHaveBeenCalledWith("session-1");
      expect(runBatchMock).toHaveBeenCalledWith("/tmp/session.wav", {
        numSpeakers: 2,
      });
    });

    expect(handleBatchFailedMock).not.toHaveBeenCalled();
  });

  it("uses the selected remote speaker count when generating a transcript", async () => {
    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript={false}
        isTranscriptExpanded
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Increase remote speakers" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Generate" }));

    await waitFor(() => {
      expect(runBatchMock).toHaveBeenCalledWith("/tmp/session.wav", {
        numSpeakers: 3,
      });
    });
  });

  it("shows Generate button in empty panel when audio is present but screen state is not 'empty'", async () => {
    useTranscriptScreenMock.mockReturnValue({
      kind: "ready",
      transcriptIds: [],
      liveSegments: [],
      currentActive: false,
    });

    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript={false}
        isTranscriptExpanded
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Generate/ }));

    await waitFor(() => {
      expect(runBatchMock).toHaveBeenCalledWith("/tmp/session.wav", {
        numSpeakers: 2,
      });
    });
  });

  it("keeps the audio timeline visible while the transcript panel is collapsed", () => {
    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript
        isTranscriptExpanded={false}
      />,
    );

    expect(screen.getByTestId("timeline")).toBeTruthy();
    expect(screen.queryByTestId("transcript")).toBeNull();
  });

  it.each([
    { hasTranscript: false, isTranscriptExpanded: false },
    { hasTranscript: true, isTranscriptExpanded: false },
    { hasTranscript: true, isTranscriptExpanded: true },
  ])(
    "shows transcription errors with transcript=$hasTranscript and expanded=$isTranscriptExpanded",
    ({ hasTranscript, isTranscriptExpanded }) => {
      render(
        <PostSessionAccessory
          sessionId="session-1"
          hasAudio
          hasTranscript={hasTranscript}
          isTranscriptExpanded={isTranscriptExpanded}
          batchError="Transcription timed out after 60 seconds without progress."
        />,
      );

      expect(screen.getByRole("alert").textContent).toContain("timed out");
      expect(screen.getByTestId("timeline")).toBeTruthy();
      expect(Boolean(screen.queryByTestId("transcript"))).toBe(
        isTranscriptExpanded,
      );
    },
  );

  it("lets expanded transcript content fill the resizable bottom panel", () => {
    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript
        isTranscriptExpanded
        fillHeight
      />,
    );

    const scrollArea = screen.getByTestId("transcript").parentElement;
    expect(scrollArea?.className).toContain("flex-1");
    expect(scrollArea?.className).not.toContain("h-[300px]");
    expect(scrollArea?.parentElement?.className).toContain("flex-1");
  });

  it("does not render resume listening inside the transcript panel", () => {
    render(
      <PostSessionAccessory
        sessionId="session-1"
        hasAudio
        hasTranscript
        isTranscriptExpanded
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Resume listening" }),
    ).toBeNull();
  });
});
