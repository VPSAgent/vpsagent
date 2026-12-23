<?php

use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Route;

Route::get('/', function () {
    DB::table('visits')->insert(['at' => now()]);

    return view('welcome', ['visits' => DB::table('visits')->count()]);
});
Route::get('/deep/link', fn () => 'deep link works');
