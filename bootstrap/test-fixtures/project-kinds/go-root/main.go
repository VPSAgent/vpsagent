package main

import (
	"fmt"
	"log"
	"net/http"
	"os"
)

func main() {
	page, err := os.ReadFile("templates/page.txt")
	if err != nil {
		log.Fatal(err)
	}
	http.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, string(page)) })
	log.Fatal(http.ListenAndServe(":9090", nil))
}
