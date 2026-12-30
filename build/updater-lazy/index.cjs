'use strict'

class Lazy {
  #create
  #value
  #ready = false

  constructor(create) {
    this.#create = create
  }

  get hasValue() {
    return this.#ready
  }

  get value() {
    if (!this.#ready) this.value = this.#create()
    return this.#value
  }

  set value(value) {
    this.#value = value
    this.#ready = true
    this.#create = undefined
  }
}

module.exports = { Lazy }
