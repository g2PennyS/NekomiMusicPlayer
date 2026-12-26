package main

import (
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"
)

func TestPortableCandidatesPreferNewestVersion(t *testing.T) {
	dir := t.TempDir()
	want := []string{"NekomiMusicPlayer-3.0.0.exe", "NekomiMusicPlayer-2.10.2.exe", "NekomiMusicPlayer-2.9.14.exe", "NekomiMusicPlayer-2.9.7.exe"}
	for _, name := range append(append([]string(nil), want...), "NekomiMusicPlayer-Launcher.exe", "NekomiMusicPlayer-2.0.beta.exe") {
		if err := os.WriteFile(filepath.Join(dir, name), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	got := findPortableSfx(dir)
	for i, filename := range got {
		got[i] = filepath.Base(filename)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestConcurrentQuitNotifications(t *testing.T) {
	var wait sync.WaitGroup
	for i := 0; i < 20; i++ {
		wait.Add(1)
		go func() {
			defer wait.Done()
			signalQuit()
		}()
	}
	wait.Wait()
	select {
	case <-quitChan:
	default:
		t.Fatal("quit notification was not delivered")
	}
}
